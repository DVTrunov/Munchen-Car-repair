"""
Appointments router: календарь записей клиентов.

- Запись — время, длительность, клиент, авто, мастер, что сделать, статус.
- Если клиента ещё нет в базе, при сохранении он создаётся по имени и телефону
  (сначала ищется по телефону, чтобы не плодить дубли).
- «Клиент приехал» — по записи создаётся заказ-наряд, запись получает статус arrived.
- Пересечение по времени у одного мастера — 409, если не передан force=true.
- Роль с видимостью «только свои работы» (механик) видит только свои записи и не меняет их.
- Часы работы и шаг сетки хранятся в app_settings под ключом "schedule".
"""
import json
from datetime import date, datetime, time, timedelta
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from database import get_db
from auth import get_current_user, get_owner_user
from access import OrderAccess, get_order_access
import models
from schemas import normalize_phone

router = APIRouter()

SCHEDULE_KEY = "schedule"
DEFAULT_SCHEDULE = {
    "start": "09:00",
    "end": "19:00",
    "step": 30,
    "days": [1, 2, 3, 4, 5, 6],  # 1 = понедельник … 7 = воскресенье
}

Status = Literal["booked", "confirmed", "arrived", "no_show", "cancelled"]
# Записи с этими статусами не занимают время мастера
FREE_STATUSES = ("cancelled", "no_show")


# ─── Schemas ─────────────────────────────────────────────────────────────────

class ScheduleSettings(BaseModel):
    start: str = DEFAULT_SCHEDULE["start"]
    end: str = DEFAULT_SCHEDULE["end"]
    step: Literal[15, 30, 60] = 30
    days: List[int] = DEFAULT_SCHEDULE["days"]

    @field_validator("start", "end")
    @classmethod
    def _check_time(cls, v: str) -> str:
        try:
            t = datetime.strptime(v, "%H:%M").time()
        except ValueError:
            raise ValueError("Время в формате ЧЧ:ММ")
        return t.strftime("%H:%M")

    @field_validator("days")
    @classmethod
    def _check_days(cls, v: List[int]) -> List[int]:
        days = sorted({d for d in v if 1 <= d <= 7})
        if not days:
            raise ValueError("Выберите хотя бы один рабочий день")
        return days


class AppointmentIn(BaseModel):
    start_at: datetime
    duration_min: int = Field(60, ge=15, le=24 * 60)
    end_at: Optional[datetime] = None  # окончание многодневной работы; если нет — start_at + duration_min
    client_id: Optional[int] = None
    client_name: Optional[str] = None   # для нового клиента
    client_phone: Optional[str] = None  # для нового клиента
    vehicle_id: Optional[int] = None
    car_text: Optional[str] = Field(None, max_length=150)
    employee_id: Optional[int] = None
    work: Optional[str] = None
    comment: Optional[str] = None
    status: Status = "booked"
    order_id: Optional[int] = None  # запись для уже открытого заказ-наряда


class AppointmentStatusIn(BaseModel):
    status: Status


class AppointmentShiftIn(BaseModel):
    action: Literal["extend", "move"]  # продлить на рабочий день / перенести на следующий рабочий день


class _Short(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int


class ClientRef(_Short):
    full_name: str
    phone: str


class VehicleRef(_Short):
    brand: str
    model: str
    plate_number: Optional[str] = None
    year: Optional[int] = None


class EmployeeRef(_Short):
    full_name: str


class InServiceOrder(BaseModel):
    """Заказ-наряд в работе — для панели «Сейчас в сервисе» над календарём."""
    id: int
    status: str
    created_at: datetime
    complaint: Optional[str] = None
    client: Optional[ClientRef] = None
    vehicle: Optional[VehicleRef] = None
    mechanics: List[EmployeeRef] = []
    appointment_id: Optional[int] = None
    appointment_start: Optional[datetime] = None
    appointment_employee_id: Optional[int] = None


class AppointmentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    start_at: datetime
    duration_min: int
    end_at: Optional[datetime] = None
    client_id: Optional[int] = None
    vehicle_id: Optional[int] = None
    car_text: Optional[str] = None
    employee_id: Optional[int] = None
    work: Optional[str] = None
    comment: Optional[str] = None
    status: str
    source: str
    order_id: Optional[int] = None
    created_at: datetime
    created_by: Optional[str] = None
    client: Optional[ClientRef] = None
    vehicle: Optional[VehicleRef] = None
    employee: Optional[EmployeeRef] = None


# ─── Helpers ─────────────────────────────────────────────────────────────────

def load_schedule(db: Session) -> dict:
    row = db.query(models.AppSetting).filter(models.AppSetting.key == SCHEDULE_KEY).first()
    data = dict(DEFAULT_SCHEDULE)
    if row:
        try:
            data.update(json.loads(row.value) or {})
        except ValueError:
            pass
    return ScheduleSettings(**data).model_dump()


def _get(db: Session, appointment_id: int, access: OrderAccess) -> models.Appointment:
    appt = db.query(models.Appointment).filter(models.Appointment.id == appointment_id).first()
    if not appt or (access.is_scoped and appt.employee_id != access.employee_id):
        raise HTTPException(status_code=404, detail="Запись не найдена")
    return appt


def _resolve_client(db: Session, data: AppointmentIn) -> Optional[int]:
    """client_id из формы; если клиента нет — найти по телефону или создать."""
    if data.client_id:
        if not db.get(models.Client, data.client_id):
            raise HTTPException(status_code=422, detail="Клиент не найден")
        return data.client_id
    name = (data.client_name or "").strip()
    phone = (data.client_phone or "").strip()
    if not phone:
        if name:
            raise HTTPException(status_code=422, detail="Укажите телефон нового клиента")
        return None
    phone = normalize_phone(phone)
    existing = db.query(models.Client).filter(models.Client.phone == phone).first()
    if existing:
        return existing.id
    if not name:
        raise HTTPException(status_code=422, detail="Укажите имя нового клиента")
    client = models.Client(full_name=name[:150], phone=phone)
    db.add(client)
    db.flush()
    return client.id


def appt_end(a: models.Appointment) -> datetime:
    return a.end_at or a.start_at + timedelta(minutes=a.duration_min)


def _next_working_day(d: date, days: List[int]) -> date:
    for _ in range(7):
        d += timedelta(days=1)
        if d.isoweekday() in days:
            return d
    return d


def _check_conflict(db: Session, appt_id: Optional[int], employee_id: Optional[int],
                    start: datetime, end: datetime) -> None:
    if not employee_id:
        return
    q = db.query(models.Appointment).filter(
        models.Appointment.employee_id == employee_id,
        models.Appointment.status.notin_(FREE_STATUSES),
        models.Appointment.start_at < end,
        models.Appointment.start_at >= start - timedelta(days=90),
    )
    if appt_id:
        q = q.filter(models.Appointment.id != appt_id)
    for other in q.all():
        if appt_end(other) > start:
            who = other.client.full_name if other.client else "другой клиент"
            raise HTTPException(
                status_code=409,
                detail=f"У мастера в это время уже есть запись: {other.start_at:%d.%m %H:%M}, {who}",
            )


def _apply(db: Session, appt: models.Appointment, data: AppointmentIn, force: bool) -> None:
    if data.employee_id and not db.get(models.Employee, data.employee_id):
        raise HTTPException(status_code=422, detail="Мастер не найден")
    client_id = _resolve_client(db, data)
    vehicle_id = data.vehicle_id
    if vehicle_id:
        vehicle = db.get(models.Vehicle, vehicle_id)
        if not vehicle or vehicle.client_id != client_id:
            raise HTTPException(status_code=422, detail="Автомобиль не принадлежит клиенту")
    if data.order_id is not None:
        order = db.get(models.Order, data.order_id)
        if not order:
            raise HTTPException(status_code=422, detail="Заказ-наряд не найден")
        appt.order_id = order.id
    start = data.start_at.replace(tzinfo=None, second=0, microsecond=0)
    end = start + timedelta(minutes=data.duration_min)
    if data.end_at:
        end = data.end_at.replace(tzinfo=None, second=0, microsecond=0)
        if end <= start:
            raise HTTPException(status_code=422, detail="Окончание должно быть позже начала")
        if end - start > timedelta(days=60):
            raise HTTPException(status_code=422, detail="Слишком долгая запись (больше 60 дней)")
    if not force and data.status not in FREE_STATUSES:
        _check_conflict(db, appt.id, data.employee_id, start, end)

    appt.start_at = start
    appt.end_at = end
    appt.duration_min = data.duration_min
    appt.client_id = client_id
    appt.vehicle_id = vehicle_id
    appt.car_text = (data.car_text or "").strip() or None
    appt.employee_id = data.employee_id
    appt.work = (data.work or "").strip() or None
    appt.comment = (data.comment or "").strip() or None
    appt.status = data.status


# ─── Settings ────────────────────────────────────────────────────────────────

@router.get("/settings", response_model=ScheduleSettings)
def get_schedule(db: Session = Depends(get_db), _: models.User = Depends(get_current_user)):
    return load_schedule(db)


@router.put("/settings", response_model=ScheduleSettings)
def update_schedule(
    data: ScheduleSettings,
    db: Session = Depends(get_db),
    _: models.User = Depends(get_owner_user),
):
    if data.start >= data.end:
        raise HTTPException(status_code=422, detail="Начало рабочего дня должно быть раньше конца")
    value = json.dumps(data.model_dump(), ensure_ascii=False)
    row = db.query(models.AppSetting).filter(models.AppSetting.key == SCHEDULE_KEY).first()
    if row:
        row.value = value
    else:
        db.add(models.AppSetting(key=SCHEDULE_KEY, value=value))
    db.commit()
    return data


# ─── Связь с заказ-нарядами ──────────────────────────────────────────────────

IN_SERVICE_STATUSES = (models.OrderStatus.new, models.OrderStatus.in_progress)


@router.get("/in-service", response_model=List[InServiceOrder])
def orders_in_service(
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    """Заказ-наряды «Новый» и «В работе» и их последняя запись в календаре."""
    orders = (
        db.query(models.Order)
        .filter(models.Order.status.in_(IN_SERVICE_STATUSES))
        .order_by(models.Order.created_at)
        .all()
    )
    ids = [o.id for o in orders]
    latest = {}
    if ids:
        for a in (
            db.query(models.Appointment)
            .filter(models.Appointment.order_id.in_(ids),
                    models.Appointment.status.notin_(("cancelled",)))
            .order_by(models.Appointment.start_at)
            .all()
        ):
            latest[a.order_id] = a  # по возрастанию — останется самая поздняя
    result = []
    for o in orders:
        if not access.can_see_order(o):
            continue
        mechanics = {}
        for item in access.visible_items(o):
            if item.employee and item.is_approved:
                mechanics[item.employee.id] = item.employee
        appt = latest.get(o.id)
        result.append(InServiceOrder(
            id=o.id,
            status=o.status.value if hasattr(o.status, "value") else str(o.status),
            created_at=o.created_at,
            complaint=o.complaint,
            client=ClientRef.model_validate(o.client) if o.client else None,
            vehicle=VehicleRef.model_validate(o.vehicle) if o.vehicle else None,
            mechanics=[EmployeeRef.model_validate(e) for e in mechanics.values()],
            appointment_id=appt.id if appt else None,
            appointment_start=appt.start_at if appt else None,
            appointment_employee_id=appt.employee_id if appt else None,
        ))
    return result


@router.get("/by-order/{order_id}", response_model=List[AppointmentOut])
def appointments_by_order(
    order_id: int,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    """Записи, связанные с заказ-нарядом (для страницы наряда)."""
    q = db.query(models.Appointment).filter(models.Appointment.order_id == order_id)
    if access.is_scoped:
        q = q.filter(models.Appointment.employee_id == access.employee_id)
    return q.order_by(models.Appointment.start_at).all()


# ─── Appointments ────────────────────────────────────────────────────────────

@router.get("/", response_model=List[AppointmentOut])
def list_appointments(
    date_from: date,
    date_to: date,
    employee_id: Optional[int] = None,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    if (date_to - date_from).days > 62:
        raise HTTPException(status_code=422, detail="Слишком большой период")
    range_start = datetime.combine(date_from, time.min)
    # Записи, которые пересекают период: начались до его конца и закончились после начала
    q = db.query(models.Appointment).filter(
        models.Appointment.start_at <= datetime.combine(date_to, time.max),
        or_(
            models.Appointment.end_at > range_start,
            and_(models.Appointment.end_at.is_(None), models.Appointment.start_at >= range_start),
        ),
    )
    if access.is_scoped:
        q = q.filter(models.Appointment.employee_id == access.employee_id)
    elif employee_id:
        q = q.filter(models.Appointment.employee_id == employee_id)
    return q.order_by(models.Appointment.start_at).all()


@router.post("/", response_model=AppointmentOut, status_code=201)
def create_appointment(
    data: AppointmentIn,
    force: bool = False,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
    user: models.User = Depends(get_current_user),
):
    access.require_full_access()
    appt = models.Appointment(source="staff", created_by=user.username)
    _apply(db, appt, data, force)
    db.add(appt)
    db.commit()
    db.refresh(appt)
    return appt


@router.get("/{appointment_id}", response_model=AppointmentOut)
def get_appointment(
    appointment_id: int,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    return _get(db, appointment_id, access)


@router.put("/{appointment_id}", response_model=AppointmentOut)
def update_appointment(
    appointment_id: int,
    data: AppointmentIn,
    force: bool = False,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    access.require_full_access()
    appt = _get(db, appointment_id, access)
    _apply(db, appt, data, force)
    db.commit()
    db.refresh(appt)
    return appt


@router.post("/{appointment_id}/shift", response_model=AppointmentOut)
def shift_appointment(
    appointment_id: int,
    data: AppointmentShiftIn,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    """Работа затянулась: продлить до конца следующего рабочего дня
    или перенести всю запись на следующий рабочий день."""
    access.require_full_access()
    appt = _get(db, appointment_id, access)
    schedule = load_schedule(db)
    end = appt_end(appt)
    if data.action == "extend":
        day_end = datetime.strptime(schedule["end"], "%H:%M").time()
        appt.end_at = datetime.combine(_next_working_day(end.date(), schedule["days"]), day_end)
    else:
        # Начало и окончание сдвигаются на один рабочий день (выходные пропускаются)
        length = end - appt.start_at
        same_day = end.date() == appt.start_at.date()
        appt.start_at = datetime.combine(_next_working_day(appt.start_at.date(), schedule["days"]), appt.start_at.time())
        if same_day:
            appt.end_at = appt.start_at + length
        else:
            appt.end_at = datetime.combine(_next_working_day(end.date(), schedule["days"]), end.time())
    db.commit()
    db.refresh(appt)
    return appt


@router.post("/{appointment_id}/status", response_model=AppointmentOut)
def set_appointment_status(
    appointment_id: int,
    data: AppointmentStatusIn,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    access.require_full_access()
    appt = _get(db, appointment_id, access)
    appt.status = data.status
    db.commit()
    db.refresh(appt)
    return appt


@router.delete("/{appointment_id}", status_code=204)
def delete_appointment(
    appointment_id: int,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    access.require_full_access()
    appt = _get(db, appointment_id, access)
    db.delete(appt)
    db.commit()


@router.post("/{appointment_id}/order", response_model=AppointmentOut)
def create_order_from_appointment(
    appointment_id: int,
    db: Session = Depends(get_db),
    access: OrderAccess = Depends(get_order_access),
):
    """Клиент приехал: заказ-наряд с клиентом, авто и жалобой из записи."""
    access.require_full_access()
    appt = _get(db, appointment_id, access)
    if appt.order_id and appt.order:
        return appt  # наряд уже создан — просто откроем его

    complaint = appt.work
    if appt.car_text and not appt.vehicle_id:
        complaint = f"{complaint or ''}\nАвто: {appt.car_text}".strip()
    order = models.Order(
        client_id=appt.client_id,
        vehicle_id=appt.vehicle_id,
        complaint=complaint,
        comment=appt.comment,
    )
    db.add(order)
    db.flush()
    db.add(models.StatusHistory(order_id=order.id, status=models.OrderStatus.new))
    appt.order_id = order.id
    appt.status = "arrived"
    db.commit()
    db.refresh(appt)
    return appt
