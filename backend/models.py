"""
SQLAlchemy ORM models for the СТО CRM application.

Designed for SQLite (local), with easy migration to PostgreSQL:
- No SQLite-specific types are used
- All relationships are explicit with back_populates
"""
import enum
from datetime import datetime
from typing import Optional
from sqlalchemy import (
    Column, Integer, String, Float, ForeignKey,
    DateTime, Enum as SAEnum, Text, Boolean
)
from sqlalchemy.orm import relationship
from database import Base


# ─── Enums ───────────────────────────────────────────────────────────────────

class UserRole(str, enum.Enum):
    owner = "owner"
    manager = "manager"
    mechanic = "mechanic"


class OrderStatus(str, enum.Enum):
    new = "new"
    in_progress = "in_progress"
    done = "done"
    issued = "issued"
    paid = "paid"


# Согласование позиции с клиентом (дефектовка). В суммы, документы и зарплату
# идут только согласованные позиции.
APPROVAL_PROPOSED = "proposed"   # предложено по итогам дефектовки, ждёт решения клиента
APPROVAL_APPROVED = "approved"   # согласовано (или добавлено сразу как работа)
APPROVAL_DECLINED = "declined"   # клиент отказался — уходит в «Рекомендации»
APPROVALS = (APPROVAL_PROPOSED, APPROVAL_APPROVED, APPROVAL_DECLINED)

URGENCIES = ("urgent", "recommended", "later")  # срочно / рекомендуется / можно позже


class OrderItemStatus(str, enum.Enum):
    pending = "pending"
    in_progress = "in_progress"
    done = "done"


class EmployeeRole(str, enum.Enum):
    mechanic = "mechanic"
    manager = "manager"
    owner = "owner"


class RateType(str, enum.Enum):
    fixed = "fixed"
    percent = "percent"


def apply_discount(amount: float, discount: Optional[float]) -> float:
    """Сумма после скидки в процентах (0 или None — без скидки)."""
    return round(amount * (1 - (discount or 0) / 100), 2)


# ─── Models ──────────────────────────────────────────────────────────────────

class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String(50), unique=True, index=True, nullable=False)
    hashed_password = Column(String(255), nullable=False)
    role = Column(String(50), nullable=False, default="mechanic")

    employee = relationship("Employee", foreign_keys="Employee.user_id", back_populates="user", uselist=False)


class Client(Base):
    __tablename__ = "clients"

    id = Column(Integer, primary_key=True, index=True)
    full_name = Column(String(150), nullable=False)
    phone = Column(String(20), nullable=False, index=True)
    email = Column(String(150), nullable=True)
    comment = Column(Text, nullable=True)

    vehicles = relationship("Vehicle", back_populates="client", cascade="all, delete-orphan")
    orders = relationship("Order", back_populates="client")


class Vehicle(Base):
    __tablename__ = "vehicles"

    id = Column(Integer, primary_key=True, index=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=False)
    brand = Column(String(50), nullable=False)
    model = Column(String(50), nullable=False)
    plate_number = Column(String(20), nullable=True)
    vin = Column(String(17), nullable=True)
    year = Column(Integer, nullable=True)

    client = relationship("Client", back_populates="vehicles")
    orders = relationship("Order", back_populates="vehicle")


class Employee(Base):
    __tablename__ = "employees"

    id = Column(Integer, primary_key=True, index=True)
    full_name = Column(String(150), nullable=False)
    role = Column(String(50), nullable=False, default="mechanic")
    rate_type = Column(SAEnum(RateType), nullable=False)
    rate_value = Column(Float, nullable=False, default=0.0)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True)

    user = relationship("User", foreign_keys=[user_id], back_populates="employee")
    order_items = relationship("OrderItem", back_populates="employee")

    @property
    def username(self) -> Optional[str]:
        return self.user.username if self.user else None

    def earning_for(self, item: "OrderItem") -> Optional[float]:
        """Заработок за работу: 100% суммы при отметке full_rate, иначе процент ставки.
        Для фиксированной ставки без full_rate отдельного заработка нет (None)."""
        if item.full_rate:
            return item.amount
        if self.rate_type == RateType.percent:
            return round(item.amount * self.rate_value / 100, 2)
        return None

    def salary_for(self, items) -> float:
        """Сколько получит сотрудник за набор работ.
        Процент — сумма заработков; фикс. ставка — оклад плюс работы, отданные на 100%."""
        if self.rate_type == RateType.percent:
            return round(sum(self.earning_for(i) for i in items), 2)
        return round(self.rate_value + sum(i.amount for i in items if i.full_rate), 2)


class Order(Base):
    __tablename__ = "orders"

    id = Column(Integer, primary_key=True, index=True)
    vehicle_id = Column(Integer, ForeignKey("vehicles.id"), nullable=True)
    client_id = Column(Integer, ForeignKey("clients.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)

    status = Column(SAEnum(OrderStatus), default=OrderStatus.new, nullable=False)
    total_amount = Column(Float, default=0.0, nullable=False)
    comment = Column(Text, nullable=True)
    mileage = Column(Integer, nullable=True)  # Пробег автомобиля на момент обслуживания
    complaint = Column(Text, nullable=True)  # жалоба клиента / причина обращения
    sharing_token = Column(String(36), nullable=True, unique=True, index=True)  # UUID for public share link

    vehicle = relationship("Vehicle", back_populates="orders")
    client = relationship("Client", back_populates="orders")
    items = relationship("OrderItem", back_populates="order", cascade="all, delete-orphan")
    parts = relationship("OrderPart", back_populates="order", cascade="all, delete-orphan")
    comments = relationship(
        "OrderComment", back_populates="order", cascade="all, delete-orphan",
        order_by="OrderComment.created_at"
    )
    status_history = relationship(
        "StatusHistory", back_populates="order", cascade="all, delete-orphan",
        order_by="StatusHistory.changed_at"
    )

    @property
    def approved_items(self):
        """Работы, которые идут в заказ-наряд и в суммы (без дефектовки на согласовании и отказов)."""
        return [i for i in self.items if i.is_approved]

    @property
    def approved_parts(self):
        return [p for p in self.parts if p.is_approved]

    @property
    def declined_items(self):
        """Отказы клиента — показываются в блоке «Рекомендации»."""
        return [i for i in self.items if i.approval == APPROVAL_DECLINED]


class OrderItem(Base):
    __tablename__ = "order_items"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    work_name = Column(String(255), nullable=False)
    employee_id = Column(Integer, ForeignKey("employees.id"), nullable=True)
    service_id = Column(Integer, ForeignKey("services.id"), nullable=True)  # если позиция создана из справочника — можно пересчитать цену
    price = Column(Float, nullable=False, default=0.0)
    price_variant = Column(String(100), nullable=True)  # особенность цены из справочника (для пересчёта)
    discount = Column(Float, nullable=False, default=0.0)  # скидка в процентах
    full_rate = Column(Boolean, nullable=False, default=False)  # исполнитель получает 100% суммы работы
    status = Column(SAEnum(OrderItemStatus), default=OrderItemStatus.pending, nullable=False)
    completed_at = Column(DateTime, nullable=True)  # когда работа переведена в «Выполнено» — для отчёта по выработке
    # Дефектовка
    is_defect = Column(Boolean, nullable=False, default=False)  # позиция из дефектовки (вкладка «Дефектовка»)
    approval = Column(String(20), nullable=False, default=APPROVAL_APPROVED)
    defect_note = Column(Text, nullable=True)   # что найдено при осмотре
    urgency = Column(String(20), nullable=True)  # см. URGENCIES

    order = relationship("Order", back_populates="items")
    employee = relationship("Employee", back_populates="order_items")
    service = relationship("Service")
    parts = relationship("OrderPart", back_populates="item")

    @property
    def amount(self) -> float:
        """Сумма работы с учётом скидки."""
        return apply_discount(self.price, self.discount)

    @property
    def is_approved(self) -> bool:
        return self.approval == APPROVAL_APPROVED


class StatusHistory(Base):
    __tablename__ = "status_history"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    status = Column(SAEnum(OrderStatus), nullable=False)
    changed_at = Column(DateTime, default=datetime.utcnow, nullable=False)

    order = relationship("Order", back_populates="status_history")


class ServiceCategory(Base):
    __tablename__ = "service_categories"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), nullable=False)
    parent_id = Column(Integer, ForeignKey("service_categories.id"), nullable=True)

    # self-referencing связь: категория может иметь родителя и детей (подкатегории)
    parent = relationship("ServiceCategory", remote_side=[id], back_populates="children")
    children = relationship("ServiceCategory", back_populates="parent")
    services = relationship("Service", back_populates="category")


class Service(Base):
    __tablename__ = "services"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(255), nullable=False, index=True)
    category_id = Column(Integer, ForeignKey("service_categories.id"), nullable=True)
    description = Column(Text, nullable=True)

    category = relationship("ServiceCategory", back_populates="services")
    prices = relationship("ServicePrice", back_populates="service", cascade="all, delete-orphan")


class ServicePrice(Base):
    __tablename__ = "service_prices"

    id = Column(Integer, primary_key=True, index=True)
    service_id = Column(Integer, ForeignKey("services.id"), nullable=False)
    brand = Column(String(50), nullable=True)   # Null means all brands
    model = Column(String(50), nullable=True)   # Null means all models for this brand
    variant = Column(String(100), nullable=True)  # особенность: кузов, привод и т.п. («F10 xDrive»)
    price = Column(Float, nullable=False, default=0.0)

    service = relationship("Service", back_populates="prices")


class CarBrand(Base):
    __tablename__ = "car_brands"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), unique=True, nullable=False, index=True)

    models = relationship("CarModel", back_populates="brand", cascade="all, delete-orphan")


class CarModel(Base):
    __tablename__ = "car_models"

    id = Column(Integer, primary_key=True, index=True)
    brand_id = Column(Integer, ForeignKey("car_brands.id"), nullable=False)
    name = Column(String(100), nullable=False, index=True)

    brand = relationship("CarBrand", back_populates="models")


# ─── Order Parts (Запчасти и материалы) ─────────────────────────────────────

class OrderPart(Base):
    __tablename__ = "order_parts"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    name = Column(String(255), nullable=False)
    article = Column(String(100), nullable=True)     # Артикул
    qty = Column(Float, nullable=False, default=1.0)  # Количество
    price = Column(Float, nullable=False, default=0.0) # Цена за единицу
    discount = Column(Float, nullable=False, default=0.0)  # скидка в процентах
    item_id = Column(Integer, ForeignKey("order_items.id", ondelete="SET NULL"), nullable=True)  # для какой работы
    approval = Column(String(20), nullable=False, default=APPROVAL_APPROVED)

    order = relationship("Order", back_populates="parts")
    item = relationship("OrderItem", back_populates="parts")

    @property
    def amount(self) -> float:
        """Сумма позиции (цена × количество) с учётом скидки."""
        return apply_discount(self.price * self.qty, self.discount)

    @property
    def is_approved(self) -> bool:
        return self.approval == APPROVAL_APPROVED


# ─── Order Comments (Комментарии / Дефектовка) ───────────────────────────────

class OrderComment(Base):
    __tablename__ = "order_comments"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    author = Column(String(100), nullable=False)       # username из токена
    text = Column(Text, nullable=True)
    image_path = Column(String(500), nullable=True)    # путь к файлу в uploads/
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)

    order = relationship("Order", back_populates="comments")

# ─── App Settings (ключ → JSON) ──────────────────────────────────────────────

class AppSetting(Base):
    __tablename__ = "app_settings"

    key = Column(String(100), primary_key=True)
    value = Column(Text, nullable=False, default="{}")  # JSON-строка


# ─── Appointments (Календарь записей) ────────────────────────────────────────

# Статусы записи
APPOINTMENT_STATUSES = (
    "booked",     # записан
    "confirmed",  # подтвердил (перезвонили накануне)
    "arrived",    # приехал — по записи создан заказ-наряд
    "no_show",    # не приехал
    "cancelled",  # отменена
)
# Откуда пришла запись: сотрудник записал сам или клиент через онлайн-запись (на будущее)
APPOINTMENT_SOURCES = ("staff", "online")


class Appointment(Base):
    __tablename__ = "appointments"

    id = Column(Integer, primary_key=True, index=True)
    # Местное время автосервиса (Астана) — как выбрано в календаре, без часовых поясов
    start_at = Column(DateTime, nullable=False, index=True)
    duration_min = Column(Integer, nullable=False, default=60)
    # Конец записи. Для многодневной работы — дата и время окончания (может быть через несколько дней)
    end_at = Column(DateTime, nullable=True, index=True)

    client_id = Column(Integer, ForeignKey("clients.id", ondelete="SET NULL"), nullable=True)
    vehicle_id = Column(Integer, ForeignKey("vehicles.id", ondelete="SET NULL"), nullable=True)
    car_text = Column(String(150), nullable=True)   # авто текстом, если его ещё нет в карточке клиента
    employee_id = Column(Integer, ForeignKey("employees.id", ondelete="SET NULL"), nullable=True)  # мастер
    work = Column(Text, nullable=True)              # что сделать / жалоба клиента
    comment = Column(Text, nullable=True)
    status = Column(String(20), nullable=False, default="booked")
    source = Column(String(20), nullable=False, default="staff")
    order_id = Column(Integer, ForeignKey("orders.id", ondelete="SET NULL"), nullable=True)  # заказ-наряд по записи

    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    created_by = Column(String(100), nullable=True)

    client = relationship("Client")
    vehicle = relationship("Vehicle")
    employee = relationship("Employee")
    order = relationship("Order")
