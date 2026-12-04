from __future__ import annotations

import logging
import threading
import time
from collections import deque
from datetime import date, datetime, timedelta, timezone

from .askoheat_client import AskoHeatController
from .config import Settings
from .database import HistoryStore, Reading
from .goodwe_client import GoodWeModbusReader
from .mystrom_client import MyStromClient
from .shelly_client import ShellyClient
from .wallbox_client import STATUS_TEXT, GoodWeWallboxReader

logger = logging.getLogger(__name__)


class SurplusController:
    """Core control loop: increases/decreases the AskoHeat's heater step
    step by step, depending on whether there is PV surplus left over once
    the house battery has been charged.

    The battery has priority: it is charged first, and only once it has
    reached battery_full_soc_pct does any surplus go into the water tank.
    From that point the battery no longer absorbs the surplus, which is
    exported instead - so the heater is regulated against grid feed-in.
    See _decide() for the full rule set.

    Runs on its own background thread (not as an asyncio task): the GoodWe
    and Modbus libraries are synchronous, and set_step() internally sleeps
    ASKO_DELAY seconds waiting for the readback - that would block FastAPI's
    asyncio event loop.
    """

    # A commanded step should draw noticeably more than this once actually
    # heating; anything below is treated as "not really heating" rather than
    # trusting small register noise.
    MIN_ACTIVE_LOAD_W = 50

    # The AskoHeat's own thermostat cuts the heating elements off somewhere
    # around this temperature (matches ASKOHEAT_MAX_TEMP_C in app.js, shown
    # there as the temperature chart's reference line). Only blame "at its
    # temperature limit" when the reading is actually close to this - a
    # step commanded with zero load well below it is something else (seen in
    # practice: a step-0 restart that doesn't draw power again for tens of
    # minutes for reasons we can't diagnose from the Modbus data alone).
    DEVICE_TEMP_LIMIT_C = 65
    NEAR_DEVICE_LIMIT_MARGIN_C = 5

    def __init__(
        self,
        settings: Settings,
        reader: GoodWeModbusReader,
        askoheat: AskoHeatController,
        store: HistoryStore,
        wallbox: GoodWeWallboxReader | None = None,
        shelly_meters: dict[str, ShellyClient] | None = None,
        balcony: MyStromClient | None = None,
    ) -> None:
        self._settings = settings
        self._reader = reader
        self._askoheat = askoheat
        self._store = store
        # Read-only passenger on the control loop: polled for the dashboard,
        # never consulted for a heating decision. See GoodWeWallboxReader on
        # why its connection is held open rather than reopened per tick.
        self._wallbox = wallbox
        # Last recorded charger state, so the event log keeps transitions
        # instead of one row per poll. None until the first reading.
        self._wallbox_state: dict | None = None
        self._wallbox_snapshot: dict | None = None
        self._wallbox_polled_at: float | None = None
        self._wallbox_poll_suspended = False
        # Which witness last answered "is a car drawing": "meter" (the clamp
        # on the charger's feed), "house" (the household load above the
        # heater) or "none". Shown on the page, because the two are not
        # equally trustworthy - see _poll_wallbox.
        self._wallbox_gate_source = "none"
        # Starts satisfied: a fresh process has not just watched a charge
        # end, so the first quiet tick may read the charger straight away
        # instead of leaving the panel blank for the first six minutes.
        self._wallbox_quiet_ticks = settings.wallbox_idle_ticks
        # The clamp meters, keyed by what each one is on: "grid",
        # "heatpump", "wallbox". Read-only and never consulted for a heating
        # decision, but unlike the charger they are read on every tick:
        # plain HTTP, no session limit, and nothing they do can interrupt
        # anything.
        self._shelly_meters: dict[str, ShellyClient] = dict(shelly_meters or {})
        # Last snapshot per meter, for _device_health - which reports what
        # the last poll found rather than asking again.
        self._shelly_snapshots: dict[str, dict] = {}
        # The balcony unit's plug. Read-only like the clamps, on the same
        # tick, and never consulted for a heating decision - although it
        # arguably should be one day: 600 W of production the surplus
        # calculation cannot see is 600 W the heater could have had.
        self._balcony = balcony
        self._balcony_snapshot: dict = {}
        self._current_step = settings.step_min
        self._lock = threading.Lock()
        self._latest: dict | None = None
        # (monotonic time, DC in kW, AC out kW) of the last few minutes. The
        # inverter's registers are not sampled at the same instant: under a
        # load that switches every few seconds a single read can be off by
        # kilowatts either way, so the loss is only shown as a mean.
        self._conversion: deque[tuple[float, float, float]] = deque()
        self._stop_event = threading.Event()
        # Legionella safeguard - see Settings.legionella_* and
        # _legionella_active. When the tank last reached the target
        # temperature, seeded from the record at startup so a restart does
        # not forget a cycle that already happened, then kept current from
        # the live reading each tick. None means it has never been that hot
        # in the record, which counts as overdue.
        self._last_legionella_at: datetime | None = None
        # When the current forced cycle began, so it can be stopped after
        # legionella_max_run_min rather than at a fixed clock time. None
        # whenever no cycle is running. In-memory only: a restart mid-run
        # simply starts the run again, which is the safe direction.
        self._legionella_started_at: datetime | None = None
        # When the current forced cycle first reached the target, so the
        # heating is held there for legionella_hold_min before it counts as
        # done - kill is temperature times time, not a momentary touch. None
        # whenever no cycle is holding.
        self._legionella_target_reached_at: datetime | None = None
        # The local date a scheduled run gave up on (hit the max-run cap
        # without reaching the target), so it is not restarted the same
        # evening - it stays due and is tried again the next day.
        self._legionella_abandoned_date: date | None = None
        # Set by request_legionella_run() to force one cycle now, regardless
        # of the interval or the earliest-start hour. Cleared when it starts.
        self._legionella_force_requested = False
        # Whether the run in progress was started on demand. A car that
        # interrupts a manual run re-queues it (it resumes once the charger is
        # free); a scheduled run is just deferred to the next day instead.
        self._legionella_run_manual = False
        # Last heater load actually drawn, kept so the car-charging witness
        # has a figure to subtract from the household load when there is no
        # clamp on the charger's feed to ask directly. See _car_charging.
        self._last_heater_load_w = 0
        # True for exactly the first tick after (re)reading the step from the
        # device: that tick should observe/confirm against current PV
        # conditions instead of blindly nudging the step up or down.
        self._pending_initial_hold = False

    @property
    def latest(self) -> dict | None:
        with self._lock:
            return self._latest

    def stop(self) -> None:
        self._stop_event.set()

    def run_forever(self) -> None:
        # No device is waited for. Each one reconnects on its own (see
        # app/modbus_link.py for the two permanent connections; the wallbox
        # opens and closes a connection per poll), and _tick() treats a
        # device that does not answer as a reportable condition rather than
        # a fatal one. Blocking here instead meant an immersion heater that
        # was simply switched off took the whole dashboard down with it: the
        # loop never reached its first tick, /api/live had nothing to return
        # and answered 503 for an hour while the inverter was reachable the
        # entire time.
        self._connect_once("GoodWe inverter", self._reader.connect)
        self._connect_once("AskoHeat", self._askoheat.connect)
        self._current_step = self._read_initial_step()
        self._seed_legionella_state()
        self._pending_initial_hold = True
        try:
            while not self._stop_event.is_set():
                self._tick()
                self._stop_event.wait(self._settings.poll_interval_s)
        finally:
            self._askoheat.close()
            self._reader.close()
            if self._wallbox is not None:
                self._wallbox.close()

    def _connect_once(self, device_name: str, connect_fn) -> None:
        """Connect if the device answers, carry on without it if it does not.

        Every device here degrades the service rather than stopping it, so
        none of them is worth blocking on. The connection is re-established
        by the first operation that succeeds after the device comes back.
        """
        try:
            connect_fn()
        except Exception:
            logger.warning(
                "%s did not answer at startup - continuing without it, "
                "operations will reconnect once it is back",
                device_name,
                exc_info=True,
            )

    def _conversion_mean(self, readings) -> dict:
        """DC in minus AC out, averaged over CONVERSION_WINDOW_S."""
        if readings.inverter_ac_kw is None:
            return {"conversion_loss_kw": None, "conversion_dc_in_kw": None}
        now = time.monotonic()
        dc_in = readings.pv_kw + readings.battery_discharge_kw - readings.battery_charge_kw
        self._conversion.append((now, dc_in, readings.inverter_ac_kw))
        while self._conversion and now - self._conversion[0][0] > CONVERSION_WINDOW_S:
            self._conversion.popleft()
        n = len(self._conversion)
        mean_in = sum(x[1] for x in self._conversion) / n
        mean_out = sum(x[2] for x in self._conversion) / n
        return {
            "conversion_loss_kw": round(mean_in - mean_out, 3),
            "conversion_dc_in_kw": round(mean_in, 3),
            "conversion_samples": n,
        }

    def _device_health(self, inverter_error: str | None = None) -> dict:
        """Which devices answered last time they were asked.

        Reported rather than probed: asking three devices whether they are
        there would cost three connect timeouts per request.
        """
        wallbox = self._wallbox_snapshot or {}
        health = {
            "inverter": {
                "online": inverter_error is None and self._reader.online,
                "error": inverter_error,
            },
            "askoheat": {
                "online": self._askoheat.online,
                "error": None if self._askoheat.online else "Not reachable",
            },
        }
        if self._wallbox is not None:
            health["wallbox"] = {
                "online": bool(wallbox.get("online")),
                "error": wallbox.get("error"),
            }
        for role in self._shelly_meters:
            snapshot = self._shelly_snapshots.get(role) or {}
            health["shelly_" + role] = {
                "online": bool(snapshot.get("online")),
                "error": snapshot.get("error"),
            }
        if self._balcony is not None:
            health["balcony"] = {
                "online": bool(self._balcony_snapshot.get("online")),
                "error": self._balcony_snapshot.get("error"),
            }
        return health

    def _publish_inverter_failure(self, error: str) -> None:
        """Publish a snapshot without measurements, so the dashboard can say
        what is missing.

        Without this /api/live had nothing to return and answered 503, which
        tells a reader that the service is broken rather than that one device
        is unplugged. The measurements are left empty rather than carried
        over from the last good tick: a PV figure from twenty minutes ago is
        worse than none, because nothing on the page would say how old it is.
        """
        # The charger is on its own clock and its own connection, so it is
        # still worth reading - a tick that gave up before reaching it was
        # how an unreachable inverter also blanked the wallbox panel, for no
        # reason other than the order of the lines in _tick().
        wallbox = self._poll_wallbox()
        # The clamp meters matter most exactly here. They measure on their
        # own, so with the inverter gone the page can still say what the
        # house is drawing and where most of it is going.
        shelly = self._poll_shelly_meters()
        empty = dict.fromkeys(
            (
                "pv_kw",
                "pv1_kw",
                "pv2_kw",
                "pv3_kw",
                "pv4_kw",
                "pv1_v",
                "pv2_v",
                "pv3_v",
                "pv4_v",
                "consumption_kw",
                "battery_charge_kw",
                "battery_discharge_kw",
                "grid_kw",
                "grid_import_kw",
                "grid_export_kw",
                "battery_charging",
                "battery_state",
                "battery_soc_pct",
                "heater_load_w",
                "askoheat_temp_c",
            )
        )
        with self._lock:
            self._latest = {
                **empty,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "step": self._current_step,
                "status": "error",
                "status_text": (
                    f"Inverter unreachable ({error}) - no measurements until it "
                    f"answers again, retrying every {self._settings.poll_interval_s}s"
                ),
                "wallbox": wallbox,
                "shelly": shelly,
                # Configuration, not a measurement: the labels stay even
                # when there is nothing to label.
                "pv_string_names": list(self._settings.pv_string_names),
                "heatpump_max_kw": self._settings.heatpump_max_kw or None,
                "devices": self._device_health(inverter_error=error),
            }

    def _read_initial_step(self) -> int:
        """reads the AskoHeat's currently commanded step so a restart of this
        app picks up where the device already is, instead of jumping back to
        step_min and slowly ramping back up over several poll cycles"""
        try:
            step = self._askoheat.read_step()
        except Exception:
            logger.exception(
                "Failed to read the AskoHeat's current step, starting from step_min"
            )
            return self._settings.step_min

        clamped_step = max(self._settings.step_min, min(step, self._settings.step_max))
        if clamped_step != step:
            logger.warning(
                "AskoHeat reported step %s, outside [%s, %s] - clamping",
                step, self._settings.step_min, self._settings.step_max,
            )
        logger.info("Starting from the AskoHeat's current step: %s", clamped_step)
        return clamped_step

    def _battery_full_threshold(self, heating: bool) -> float:
        """SOC at or above which the battery counts as full enough to allow
        heating.

        Lower while a heating cycle is already running: the heater's own load
        is exactly what stops the battery from charging further and pulls the
        SOC back down, so a single threshold would switch heating on and off
        every few minutes.
        """
        if heating:
            return self._settings.battery_keep_heating_soc_pct
        return self._settings.battery_full_soc_pct

    def _seed_legionella_state(self) -> None:
        """Read when the tank was last at the legionella target, so a restart
        continues the interval clock instead of resetting it to now."""
        if not self._settings.legionella_enabled:
            return
        last = self._store.last_temp_at_or_above(self._settings.legionella_target_c)
        if last:
            try:
                self._last_legionella_at = datetime.fromisoformat(last)
            except ValueError:
                self._last_legionella_at = None
        logger.info(
            "Legionella safeguard on: target %.0f°C every %.0f days, from %02d:00 "
            "local, hold %.0f min, up to %.0f min per run; tank last at target: %s",
            self._settings.legionella_target_c,
            self._settings.legionella_interval_days,
            self._settings.legionella_hour_from,
            self._settings.legionella_hold_min,
            self._settings.legionella_max_run_min,
            self._last_legionella_at.isoformat() if self._last_legionella_at else "never",
        )

    def request_legionella_run(self) -> bool:
        """Ask for one forced cycle to start on the next tick, ignoring the
        interval and the earliest-start hour (but not the hold or the max-run
        cap). Returns False when the safeguard is disabled, so nothing would
        pick the request up.
        """
        if not self._settings.legionella_enabled:
            return False
        self._legionella_force_requested = True
        return True

    def _end_legionella_run(self, now: datetime) -> None:
        """A forced run finished - the tank held at target long enough."""
        self._last_legionella_at = now
        self._legionella_started_at = None
        self._legionella_target_reached_at = None
        self._legionella_abandoned_date = None
        self._legionella_run_manual = False

    def _abandon_legionella_run(self, now: datetime) -> None:
        """A forced run did not finish - it hit the max-run cap, or a car
        started charging and took the heater's slot on the fuse.

        The interval clock is deliberately NOT reset - the water never got
        hot, so the safeguard is still due - but the day is marked so the run
        is retried tomorrow rather than restarted this same evening.
        """
        self._legionella_started_at = None
        self._legionella_target_reached_at = None
        self._legionella_abandoned_date = now.astimezone().date()
        self._legionella_run_manual = False

    def _car_charging(self, at_wallbox: dict, consumption_kw: float | None) -> bool:
        """Whether the EV charger is drawing right now.

        The heater must never be stacked on a charging car: on this
        connection the two together can reach the main fuse. The clamp on the
        charger's feed answers directly and is believed first; the gate from
        last tick already carries the charge-pause hysteresis, so a brief
        pause within a charge is not mistaken for the car leaving. Without a
        clamp, the household load above the heater is the fallback it has
        always been.
        """
        s = self._settings
        if at_wallbox.get("online") and at_wallbox.get("total_kw") is not None:
            if at_wallbox["total_kw"] >= s.wallbox_meter_busy_kw:
                return True
            return self._wallbox_poll_suspended
        if consumption_kw is not None:
            vehicle_load = consumption_kw - max(self._last_heater_load_w, 0) / 1000
            return vehicle_load >= s.wallbox_busy_load_kw
        return self._wallbox_poll_suspended

    def _legionella_active(
        self, askoheat_temp_c: float | None, now: datetime, car_charging: bool
    ) -> bool:
        """Whether the safeguard should force heating this tick.

        A cycle starts when enabled and the tank has not reached the target
        for longer than the interval - or on demand (request_legionella_run).
        A scheduled cycle starts no earlier than legionella_hour_from and at
        most once a day; a manual one ignores both. Once started, a run keeps
        forcing until the (bottom) sensor reaches the target and has been held
        there for legionella_hold_min - kill is temperature times time, not a
        momentary touch - or until legionella_max_run_min has passed, whichever
        comes first. A run that times out is retried the next day, so nothing
        heats through the night and no single run runs on indefinitely.

        A charging car vetoes the whole thing: the heater is never stacked on
        the charger (they share the main fuse). A run interrupted that way
        counts as not having happened - the interval clock is untouched, so it
        stays due - and is retried the next day (a manual run resumes as soon
        as the charger is free). A car already charging simply keeps a cycle
        from starting.

        Side effect: the target reached this tick, by any means - a sunny day
        that got there on its own included - resets the interval clock, so the
        safeguard never fires in a summer the sun already handles.
        """
        s = self._settings
        if not s.legionella_enabled:
            self._legionella_started_at = None
            self._legionella_target_reached_at = None
            self._legionella_force_requested = False
            self._legionella_run_manual = False
            return False

        hot = askoheat_temp_c is not None and askoheat_temp_c >= s.legionella_target_c

        # Whether a cycle is due, read from the clock as it stands BEFORE this
        # tick resets it - otherwise a tick that reaches the target would mark
        # the cycle done and, being still hot the next tick, keep starting
        # fresh runs forever.
        due = (
            self._last_legionella_at is None
            or now - self._last_legionella_at >= timedelta(days=s.legionella_interval_days)
        )
        # The interval clock resets whenever the tank is at target, by any
        # means; this only decides when the next cycle is due.
        if hot:
            self._last_legionella_at = now

        # A charging car has the right of way: never add the heater on top of
        # it. A run under way is torn down as if it had not happened (the
        # interval clock is left alone, so it stays due) - a manual run is
        # re-queued to resume once the charger is free, a scheduled one is
        # deferred to the next day. A car already charging simply blocks the
        # start below.
        if car_charging:
            if self._legionella_started_at is not None:
                if self._legionella_run_manual:
                    self._legionella_started_at = None
                    self._legionella_target_reached_at = None
                    self._legionella_run_manual = False
                    self._legionella_force_requested = True
                else:
                    self._abandon_legionella_run(now)
            return False

        # A run already under way keeps forcing until the hold completes or the
        # run hits its time cap, regardless of the interval clock.
        if self._legionella_started_at is not None:
            if self._legionella_target_reached_at is not None:
                if now - self._legionella_target_reached_at >= timedelta(
                    minutes=s.legionella_hold_min
                ):
                    self._end_legionella_run(now)
                    return False
                return True
            if hot:
                # Reached target: begin the hold, or finish at once when none.
                if s.legionella_hold_min <= 0:
                    self._end_legionella_run(now)
                    return False
                self._legionella_target_reached_at = now
                return True
            if now - self._legionella_started_at >= timedelta(minutes=s.legionella_max_run_min):
                self._abandon_legionella_run(now)
                return False
            return True

        # Not running - decide whether to start one this tick.
        manual = self._legionella_force_requested
        if manual:
            # On demand: skip the interval and the earliest-start hour.
            pass
        elif not due:
            return False
        elif self._legionella_abandoned_date == now.astimezone().date():
            # Already tried and gave up today; wait for tomorrow.
            return False
        elif now.astimezone().hour < s.legionella_hour_from:
            return False

        self._legionella_force_requested = False
        self._legionella_run_manual = manual
        self._legionella_started_at = now
        self._legionella_abandoned_date = None
        if hot:
            if s.legionella_hold_min <= 0:
                self._end_legionella_run(now)
                return False
            self._legionella_target_reached_at = now
        return True

    def _legionella_status(
        self, askoheat_temp_c: float | None, heater_load_w: int, now: datetime
    ) -> tuple[str, str]:
        """Status line for a forced legionella cycle."""
        if heater_load_w < 0:
            return "error", "Failed to control the AskoHeat - check the connection"
        s = self._settings
        temp = f"{askoheat_temp_c:.0f}°C" if askoheat_temp_c is not None else "?"

        # Holding at target: say how far through the hold we are.
        if self._legionella_target_reached_at is not None:
            held = int((now - self._legionella_target_reached_at).total_seconds() // 60)
            return (
                "legionella",
                f"Legionella protection: holding ≥{s.legionella_target_c:.0f}°C "
                f"(now {temp}, {held}/{s.legionella_hold_min:.0f} min)",
            )

        if self._last_legionella_at is not None:
            ago = f", last reached {(now - self._last_legionella_at).days} days ago"
        else:
            ago = ", never reached in the record"
        if heater_load_w < self.MIN_ACTIVE_LOAD_W:
            return (
                "legionella",
                f"Legionella protection: step {s.step_max} commanded but "
                f"AskoHeat not heating ({temp}) - may be at its limit below the "
                f"{s.legionella_target_c:.0f}°C target",
            )
        if self._legionella_started_at is not None:
            elapsed = int((now - self._legionella_started_at).total_seconds() // 60)
            cap = f", {elapsed}/{s.legionella_max_run_min:.0f} min"
        else:
            cap = ""
        return (
            "legionella",
            f"Legionella protection: heating to {s.legionella_target_c:.0f}°C on grid power "
            f"(now {temp}{ago}{cap})",
        )

    def _car_status(self, at_wallbox: dict, heater_load_w: int) -> tuple[str, str]:
        """Status line while the heater is held off for a charging car."""
        if heater_load_w < 0:
            return "error", "Failed to control the AskoHeat - check the connection"
        kw = at_wallbox.get("total_kw") if at_wallbox.get("online") else None
        drawing = f" ({kw:.1f}kW)" if kw is not None else ""
        fuse = (
            f" to stay under the {self._settings.main_fuse_a:.0f}A main fuse"
            if self._settings.main_fuse_a > 0
            else " to keep the two off the same fuse"
        )
        return "car", f"Car charging{drawing} - heater held off{fuse}"

    def _decide(self, readings, step_before: int) -> tuple[str, str]:
        """decides this tick's step change - "up", "down" or "hold" - along
        with a short reason code the status text is built from.

        Battery first: no surplus goes into the water tank before the house
        battery has reached battery_full_soc_pct (battery_keep_heating_soc_pct
        while a cycle is already running, see _battery_full_threshold). That
        matters from autumn onwards, when a day's surplus is no longer enough
        to both fill the battery and heat the tank - in summer the battery is
        full by midday anyway and this barely changes when heating starts.

        The ORDER of the checks decides which reason is reported, not what
        happens: every branch below that returns "down" would return "down"
        in any order. No-surplus is checked before the SOC because it is the
        binding reason when both are true - with the house importing there is
        nothing charging the battery either, so "battery has priority" would
        name a condition that is not what is holding heating back. Measured
        on this installation's own history before the change: of all ticks
        reported as "battery", 78% had the battery not charging at all and
        64% had it actively discharging.

        Once the battery is full it stops absorbing the surplus, and what
        happens to that surplus then decides how the heater is regulated
        (grid_kw is positive while exporting, negative while importing):
          - importing, or the battery discharging to cover the heater: the
            heater is taking more than is available, drop a step;
          - exporting at least surplus_step_margin_kw: clear surplus, add a
            step;
          - exporting less than that: hold, since the smallest step (~600W)
            would not fit into what is left and would pull from the grid;
          - no grid flow at all with the battery full and idle: this is the
            important case on this installation, which runs at 0% feed-in
            (see README). The inverter curtails the PV strings instead of
            exporting, so the surplus is invisible in the readings - PV just
            tracks the load. Add a step and let the inverter release some of
            the curtailed production to cover it; if it turns out there was
            nothing left, the battery starts discharging and the rule above
            takes the step straight back.
        """
        heating = step_before > self._settings.step_min
        soc = readings.battery_soc_pct

        if soc is None:
            # An unknown SOC counts as "not full", which keeps the battery's
            # priority intact instead of heating on a guess.
            return "down", "soc_unknown"

        # No surplus at all, whatever the SOC says.
        if not readings.battery_charging:
            return "down", "battery_discharging"
        if readings.grid_kw <= -self._settings.zero_threshold_kw:
            return "down", "grid_import"

        # Past here there is something to distribute, so the battery's
        # priority really is what keeps it away from the heater.
        if soc < self._battery_full_threshold(heating):
            return "down", "charging_battery"

        if readings.grid_kw >= self._settings.surplus_step_margin_kw:
            return "up", "surplus"
        if readings.grid_kw >= self._settings.zero_threshold_kw:
            return "hold", "balanced"
        return "up", "surplus_curtailed"

    def _describe_status(
        self,
        reason: str,
        readings,
        step_before: int,
        heater_load_w: int,
        askoheat_temp_c: float | None,
        is_initial_hold: bool = False,
        blocked_by_temp: bool = False,
    ) -> tuple[str, str]:
        """derives a short status code + human-readable text for the dashboard,
        explaining what the control loop is doing this tick and why"""
        if heater_load_w < 0:
            return "error", "Failed to control the AskoHeat - check the connection"

        # A commanded step that isn't actually drawing power. Surface that
        # regardless of what the surplus calculation says, since "we're
        # commanding heat but nothing is happening" is the most actionable
        # thing the dashboard can show - but only blame the device's
        # temperature limit when the reading is actually close to it, not
        # whenever this happens (see DEVICE_TEMP_LIMIT_C above).
        if self._current_step > 0 and heater_load_w < self.MIN_ACTIVE_LOAD_W:
            temp_note = f" ({askoheat_temp_c:.0f}°C)" if askoheat_temp_c is not None else ""
            near_device_limit = (
                askoheat_temp_c is not None
                and askoheat_temp_c >= self.DEVICE_TEMP_LIMIT_C - self.NEAR_DEVICE_LIMIT_MARGIN_C
            )
            if near_device_limit:
                return (
                    "capped",
                    f"Step {self._current_step}/{self._settings.step_max} commanded but "
                    f"AskoHeat is not heating{temp_note} - likely at its temperature limit "
                    f"(device cuts off around {self.DEVICE_TEMP_LIMIT_C:.0f}°C)",
                )
            return (
                "capped",
                f"Step {self._current_step}/{self._settings.step_max} commanded but "
                f"AskoHeat is not heating{temp_note} - cause unclear, well below the "
                f"device's ~{self.DEVICE_TEMP_LIMIT_C:.0f}°C temperature limit",
            )

        if blocked_by_temp:
            return (
                "warm",
                f"PV surplus available but AskoHeat still warm "
                f"({askoheat_temp_c:.0f}°C > {self._settings.heating_start_max_temp_c:.0f}°C) "
                f"- waiting to cool down before starting to heat again",
            )

        soc = readings.battery_soc_pct
        soc_text = f"{soc:.0f}%" if soc is not None else "unknown"
        # Taken from battery_state, not battery_charging: the latter is true
        # while the battery sits idle inside the dead band, which is how this
        # text used to report "charging at 9%" with the battery at -4W and
        # the house importing 1.7kW.
        flow_text = {
            "charging": f"charging at {readings.battery_charge_kw:.2f}kW",
            "discharging": f"discharging at {readings.battery_discharge_kw:.2f}kW",
        }.get(readings.battery_state, "idle")

        # Two different thresholds depending on whether a heating cycle was
        # already running, so say which one is actually being applied.
        was_heating = step_before > self._settings.step_min
        threshold = self._battery_full_threshold(was_heating)
        goal = (
            f"needs {threshold:.0f}% to keep heating"
            if was_heating
            else f"heating starts at {threshold:.0f}%"
        )
        battery_full = soc is not None and soc >= threshold

        if is_initial_hold:
            condition = {
                "surplus": "surplus available",
                "surplus_curtailed": "battery full and grid balanced",
                "balanced": "surplus and heater balanced",
                "charging_battery": f"battery at {soc_text}, not full yet",
                "soc_unknown": "battery SOC unavailable",
                "battery_discharging": "battery discharging",
                "grid_import": "importing from the grid",
            }[reason]
            return (
                "holding",
                f"Resumed at step {self._current_step}/{self._settings.step_max} "
                f"(read from device, {condition}) - adjusting from the next cycle",
            )

        heater_note = (
            f"reducing heater step to {self._current_step}"
            if self._current_step < step_before
            else "heater off"
        )

        if reason == "soc_unknown":
            return (
                "battery",
                f"Battery SOC could not be read - treating the battery as not full, "
                f"so it keeps priority ({heater_note})",
            )

        if reason == "charging_battery":
            return (
                "battery",
                f"Battery has priority: at {soc_text} and {flow_text}, "
                f"{goal} ({heater_note})",
            )

        if reason in ("surplus", "surplus_curtailed"):
            source = (
                f"exporting {readings.grid_kw:.2f}kW"
                if reason == "surplus"
                else "battery full and idle, so PV is being curtailed"
            )
            if self._current_step > step_before:
                return (
                    "increasing",
                    f"Battery charged ({soc_text}), {source} - increasing heater step",
                )
            return (
                "max",
                f"Battery charged ({soc_text}), {source} - heater already at "
                f"maximum step",
            )

        if reason == "balanced":
            return (
                "balanced",
                f"Battery charged ({soc_text}), surplus and heater balanced "
                f"({readings.grid_kw:+.2f}kW grid) - holding step "
                f"{self._current_step}/{self._settings.step_max}",
            )

        # The battery's own flow is already in the cause when it is the
        # cause, so don't repeat it there.
        if reason == "battery_discharging":
            cause = f"battery {flow_text}"
            battery_note = f" Battery at {soc_text}, {goal}."
        else:
            cause = f"importing {abs(readings.grid_kw):.2f}kW from the grid"
            battery_note = f" Battery at {soc_text} ({flow_text}), {goal}."
        # Name the second condition too, but only while it is one: below the
        # threshold the heater would stay off even if the surplus came back
        # this minute. Once the battery is full it is just noise.
        if battery_full:
            battery_note = ""
        if self._current_step < step_before:
            return (
                "decreasing",
                f"No surplus ({cause}) - reducing heater step.{battery_note}",
            )
        return "off", f"No surplus ({cause}) - heater off.{battery_note}"

    def _tick(self) -> None:
        try:
            readings = self._reader.read()
        except Exception as exc:
            logger.exception("Failed to fetch GoodWe data")
            # Nothing can be decided or recorded without the inverter, but
            # the dashboard can still be told why.
            self._publish_inverter_failure(str(exc))
            return

        # Read temperature up front (not just after set_step as before) since
        # the heating-start hysteresis below needs it to make the step
        # decision - this also saves the second Modbus round-trip we used to
        # do after set_step().
        try:
            askoheat_temp_c = self._askoheat.read_temperature_c()
        except Exception:
            logger.exception("Failed to read the AskoHeat temperature")
            askoheat_temp_c = None

        # The clamp meters are read here, BEFORE the heating decision, because
        # one of them now changes it: a car on the charger vetoes heating, so
        # the heater is never stacked on it (together they can reach the main
        # fuse). These are quick local HTTP GETs and the client never raises,
        # so a meter that is slow or away cannot hold the decision up for more
        # than its short timeout. Read once and reused for the record below.
        shelly = self._poll_shelly_meters() or {}
        at_grid = shelly.get("grid") or {}
        at_heatpump = shelly.get("heatpump") or {}
        at_wallbox = shelly.get("wallbox") or {}

        now = datetime.now(timezone.utc)
        step_before = self._current_step
        is_initial_hold = self._pending_initial_hold
        blocked_by_temp = False
        car_charging = self._car_charging(at_wallbox, readings.consumption_kw)
        # The legionella safeguard overrides PV regulation entirely: once the
        # water has been too cold for too long it is driven to the target on
        # grid power, ignoring surplus, SOC and the start hysteresis. A
        # charging car vetoes even that - see _legionella_active, which tears
        # a running cycle down as "not happened" so it is retried another day.
        legionella = self._legionella_active(askoheat_temp_c, now, car_charging)

        if legionella:
            self._current_step = self._settings.step_max
            self._pending_initial_hold = False
        elif car_charging:
            # A car is drawing: hold the heater off, or switch it off if it
            # was running, so it is never stacked on the charger. This covers
            # ordinary PV heating too, not only the forced cycle.
            self._current_step = self._settings.step_min
            self._pending_initial_hold = False
        else:
            # Battery before water tank, then feed-in regulation - see _decide().
            action, reason = self._decide(readings, step_before)

            if is_initial_hold:
                # First tick after (re)reading the step from the device: hold
                # it and just observe this cycle's conditions instead of
                # blindly nudging it up or down - see the "holding" case.
                self._pending_initial_hold = False
            elif action == "up":
                # Hysteresis: only START a new heating cycle (step 0 -> >0)
                # while the tank is at or below heating_start_max_temp_c. Once
                # heating is already running (step > 0), keep adjusting it
                # normally and let the device's own (higher) temperature limit
                # stop it - see the "capped" status above. Without this,
                # heating would start and stop repeatedly right at the
                # device's cutoff temperature.
                starting_new_cycle = step_before == self._settings.step_min
                if (
                    starting_new_cycle
                    and askoheat_temp_c is not None
                    and askoheat_temp_c > self._settings.heating_start_max_temp_c
                ):
                    blocked_by_temp = True
                else:
                    self._current_step = min(
                        self._current_step + 1, self._settings.step_max
                    )
            elif action == "down":
                self._current_step = max(self._current_step - 1, self._settings.step_min)
            # action == "hold": leave the step (see _decide's dead band)

        try:
            heater_load_w = self._askoheat.set_step(self._current_step)
        except Exception:
            logger.exception("Failed to control the AskoHeat")
            heater_load_w = -1

        self._last_heater_load_w = max(heater_load_w, 0)

        if legionella:
            status, status_text = self._legionella_status(
                askoheat_temp_c, heater_load_w, now
            )
        elif car_charging:
            status, status_text = self._car_status(at_wallbox, heater_load_w)
        else:
            status, status_text = self._describe_status(
                reason,
                readings,
                step_before,
                heater_load_w,
                askoheat_temp_c,
                is_initial_hold,
                blocked_by_temp,
            )

        # The clamp meters were already read at the top of the tick (the car
        # gate needs them before the decision); each one fills its own columns
        # in the record, a meter that is away leaving them NULL rather than a
        # zero that would read as "measured nothing".
        balcony = self._poll_balcony()

        # Dashboard-only, and after the heating decision for the same reason.
        # Two witnesses to "is a car drawing", in order of preference: the
        # clamp on the charger's own feed, and - if that meter is away - the
        # household load above the heater, which is what this had to make do
        # with before the clamp existed. heater_load_w is -1 when the
        # AskoHeat failed. See _poll_wallbox.
        wallbox = self._poll_wallbox(
            readings.consumption_kw - max(heater_load_w, 0) / 1000,
            at_wallbox.get("total_kw") if at_wallbox.get("online") else None,
        )

        timestamp = now.isoformat()
        reading = Reading(
            timestamp=timestamp,
            pv_kw=readings.pv_kw,
            consumption_kw=readings.consumption_kw,
            battery_charge_kw=readings.battery_charge_kw,
            battery_discharge_kw=readings.battery_discharge_kw,
            grid_kw=readings.grid_kw,
            battery_charging=readings.battery_charging,
            battery_soc_pct=readings.battery_soc_pct,
            step=self._current_step,
            heater_load_w=heater_load_w,
            askoheat_temp_c=askoheat_temp_c,
            status=status,
            status_text=status_text,
            wallbox_power_kw=(wallbox or {}).get("power_kw"),
            wallbox_status_code=(wallbox or {}).get("status_code"),
            wallbox_charging=(wallbox or {}).get("charging"),
            wallbox_energy_kwh=(wallbox or {}).get("total_energy_kwh"),
            shelly_grid_kw=at_grid.get("total_kw"),
            shelly_phase_kw=at_grid.get("phase_kw"),
            shelly_currents_a=at_grid.get("currents_a"),
            shelly_import_kwh=at_grid.get("import_kwh"),
            shelly_export_kwh=at_grid.get("export_kwh"),
            heatpump_kw=at_heatpump.get("total_kw"),
            heatpump_phase_kw=at_heatpump.get("phase_kw"),
            heatpump_energy_kwh=at_heatpump.get("import_kwh"),
            wallbox_meter_kw=at_wallbox.get("total_kw"),
            wallbox_meter_phase_kw=at_wallbox.get("phase_kw"),
            wallbox_meter_energy_kwh=at_wallbox.get("import_kwh"),
            load_phase_kw=readings.load_phase_kw,
            pv_string_kw=readings.pv_string_kw,
            balcony_kw=(balcony or {}).get("power_kw"),
            balcony_energy_kwh=(balcony or {}).get("energy_since_boot_kwh"),
            inverter_ac_kw=readings.inverter_ac_kw,
            battery_temp_c=readings.battery_temp_c,
        )
        self._store.insert(reading)
        # A suspended poll carries either the previous snapshot or no reading
        # at all, so there is no transition to record and no complete payload
        # to record it from.
        if wallbox is not None and not wallbox.get("poll_suspended"):
            self._record_wallbox_event(timestamp, wallbox)

        # What the inverter's own four numbers fail to account for: energy in
        # minus energy out. Measured here at a steady 0.12kW with the battery
        # idle and no PV - where no conversion happens at all - rising to
        # 0.18kW while the battery discharges, and flat across the whole
        # discharge range from 0.5 to 13kW. A conversion loss would scale
        # with the power; a fixed draw does not. See README section 8.
        balance_gap_kw = round(
            readings.pv_kw
            + readings.battery_discharge_kw
            - readings.battery_charge_kw
            - readings.consumption_kw
            - readings.grid_kw,
            3,
        )

        with self._lock:
            self._latest = {
                "timestamp": timestamp,
                "pv_kw": readings.pv_kw,
                "consumption_kw": readings.consumption_kw,
                "battery_charge_kw": readings.battery_charge_kw,
                "battery_discharge_kw": readings.battery_discharge_kw,
                "grid_kw": readings.grid_kw,
                # Same quantity, split by direction. The meter reports one
                # signed value (positive = export on this inverter) and the
                # database keeps it that way, but every reader downstream
                # gets named, always-positive numbers - which direction a
                # sign means is a per-vendor convention, a label is not.
                "grid_import_kw": max(0.0, -readings.grid_kw),
                "grid_export_kw": max(0.0, readings.grid_kw),
                "battery_charging": readings.battery_charging,
                "battery_state": readings.battery_state,
                "battery_soc_pct": readings.battery_soc_pct,
                # The house load split over the three phases, from the
                # inverter rather than from a clamp - so the imbalance is
                # visible wherever the clamp meters happen to be.
                "load_phase_kw": (
                    list(readings.load_phase_kw) if readings.load_phase_kw else None
                ),
                # Flat keys rather than a list, and named exactly like the
                # history columns, so the dashboard reads a live row and a
                # recorded row the same way.
                **_pv_string_fields(readings.pv_string_kw, readings.pv_string_v),
                "pv_string_names": list(self._settings.pv_string_names),
                "step": self._current_step,
                "heater_load_w": heater_load_w,
                "askoheat_temp_c": askoheat_temp_c,
                "status": status,
                "status_text": status_text,
                "balance_gap_kw": balance_gap_kw,
                # The same gap measured: DC in (PV, battery) minus AC out.
                "inverter_ac_kw": readings.inverter_ac_kw,
                **self._conversion_mean(readings),
                "battery_temp_c": readings.battery_temp_c,
                "wallbox": wallbox,
                "shelly": shelly,
                "balcony": balcony,
                "balcony_nominal_w": self._settings.balcony_nominal_w or None,
                "balcony_model": self._settings.balcony_model or None,
                "heatpump_max_kw": self._settings.heatpump_max_kw or None,
                "devices": self._device_health(),
            }

        logger.info(
            "step=%s pv=%.2fkW consumption=%.2fkW battery_charge=%.2fkW battery_discharge=%.2fkW soc=%s%% grid=%.2fkW -> askoheat_load=%sW temp=%sC [%s] %s",
            self._current_step,
            readings.pv_kw,
            readings.consumption_kw,
            readings.battery_charge_kw,
            readings.battery_discharge_kw,
            f"{readings.battery_soc_pct:.0f}" if readings.battery_soc_pct is not None else "?",
            readings.grid_kw,
            heater_load_w,
            f"{askoheat_temp_c:.1f}" if askoheat_temp_c is not None else "?",
            status,
            status_text,
        )

    def _poll_shelly_meters(self) -> dict[str, dict] | None:
        """Read every clamp meter, every tick, keyed by what it is on.

        No gate and no slower clock, unlike _poll_wallbox: these are HTTP
        GETs against devices that are happy to be asked and have nothing to
        interrupt. The client never raises, so a meter that is away arrives
        here as a payload with online=False rather than as a missing key -
        which keeps a dead meter apart from one that was never installed.
        """
        if not self._shelly_meters:
            return None
        for role, client in self._shelly_meters.items():
            self._shelly_snapshots[role] = client.as_dict()
        return dict(self._shelly_snapshots)

    def _poll_balcony(self) -> dict | None:
        """Read the balcony inverter's plug, every tick.

        Same clock and same reasoning as the clamp meters: an HTTP GET
        against a device that does not mind being asked. The client never
        raises, so a plug that is away arrives as online=False rather than
        as a missing key - which keeps a plug that was unplugged apart from
        a house that never had one.

        None when there is no balcony configured at all, which is what
        leaves balcony_kw NULL in the record. NULL there means "nobody was
        measuring", and energy_buckets reports that stretch as unmeasured
        instead of as a balcony that produced nothing.
        """
        if self._balcony is None:
            return None
        self._balcony_snapshot = self._balcony.as_dict()
        return dict(self._balcony_snapshot)

    def _poll_wallbox(
        self,
        vehicle_load_kw: float | None = None,
        charger_kw: float | None = None,
    ) -> dict | None:
        """Read the charger on its own, slower clock - and not at all while a
        car is drawing.

        The heating loop runs every minute, but the charger has only one
        free Modbus slot and the owner's own app competes for it, so it is
        read every wallbox_poll_interval_s instead. Between reads the last
        snapshot is reused, which keeps the dashboard populated and gives
        the energy integration a value to carry forward.

        Reading ANY register interrupts a charge in progress on this
        hardware. The box drops the charging current to 0A while still
        reporting status 3 ("Charging"), and the car takes current again
        around two minutes after the TCP connection closes. Known on the
        GW11K-HCA as evcc discussion #13970, and from the other side on the
        G2 as #30669, where opening a connection at all stops the charge.

        Measured here on 25 Oct 2026: charges ran 3.5 minutes and paused 2.3
        minutes, a 5.9-minute cycle that is exactly this poll interval
        rounded up to the 70s tick grid, with every pause starting one tick
        after a poll. The rhythm was identical whether the energy came from
        the grid at 16kW, from the house battery at zero grid import, or
        from PV, and identical across every import limit tried - none of
        those was the cause. With polling off the same car then charged 17.6
        minutes without a break, against a previous best of 3.6 minutes in
        four days of data.

        So while a car draws, the charger is left alone and the last
        snapshot is reused. The cost is a dashboard panel that freezes
        during a charge; the alternative is a car that charges at 58% duty.

        What has changed is who answers the question. charger_kw is the clamp
        meter on the charger's own feed and is used whenever it is there: it
        measures the car and nothing else, at 1W resolution, on the same tick
        as the decision. vehicle_load_kw - the household load above the
        heater - remains as the fallback for a meter that is away, and it was
        never a good witness: it had to be thresholded at 3.0kW to keep an
        oven out, which left a single-phase car at the 6A minimum (1.38kW)
        invisible, and it counted any other appliance as a car.

        Both strategies are kept and WALLBOX_POLL_MODE picks one. The above
        is "gated". In "direct" the charger is read every
        wallbox_poll_interval_s whatever the house is doing - the behaviour
        from before the fault was found. That mode exists because the fault
        is the charger's own: a firmware change can end it, and the only way
        to find out is to read again and watch whether a charge survives. It
        is a test, so the default is "gated" and anything unrecognised lands
        there too.
        """
        if self._wallbox is None:
            return None

        if self._settings.wallbox_poll_mode == "direct":
            self._wallbox_poll_suspended = False
            # Leave the gated counter at rest. Switching back is a restart,
            # and the first tick after it must not start out believing a
            # charge is already under way.
            self._wallbox_quiet_ticks = self._settings.wallbox_idle_ticks
            if self._wallbox_poll_due(self._settings.wallbox_poll_interval_s):
                self._read_wallbox()
            if self._wallbox_snapshot is None:
                return None
            return {
                **self._wallbox_snapshot,
                "poll_suspended": False,
                "poll_mode": "direct",
            }

        if charger_kw is not None:
            drawing = charger_kw >= self._settings.wallbox_meter_busy_kw
            self._wallbox_gate_source = "meter"
        elif vehicle_load_kw is not None:
            drawing = vehicle_load_kw >= self._settings.wallbox_busy_load_kw
            self._wallbox_gate_source = "house"
        else:
            drawing = None
            self._wallbox_gate_source = "none"

        if drawing is None:
            # Neither witness answered: the clamp is away and the inverter is
            # unreachable too. Keep whatever the last tick decided rather
            # than risk cutting a charge that is probably still running.
            busy = self._wallbox_poll_suspended
        else:
            self._wallbox_quiet_ticks = 0 if drawing else self._wallbox_quiet_ticks + 1
            # One quiet tick is not the end of a charge - it may be a pause,
            # and reading into a pause is what stops the car coming back.
            # Wait out wallbox_idle_ticks before calling it over. The clamp
            # sees a pause as clearly as it sees a charge, but what the pause
            # means to the car is unchanged, so the hysteresis stays.
            busy = (
                drawing
                or self._wallbox_quiet_ticks < self._settings.wallbox_idle_ticks
            )
        self._wallbox_poll_suspended = busy

        if busy:
            if self._wallbox_snapshot is None:
                # Restarted mid-charge, so there is nothing to reuse. Polling
                # once just to fill the panel would cut the charge, which is
                # the whole thing this is avoiding - report the gap instead.
                return {
                    "poll_suspended": True,
                    "awaiting_first_read": True,
                    "poll_mode": "gated",
                    "gate_source": self._wallbox_gate_source,
                }
            return {
                **self._wallbox_snapshot,
                "poll_suspended": True,
                "poll_mode": "gated",
                "gate_source": self._wallbox_gate_source,
            }

        # Any car on the cable is read on a slower clock. Parked, there is
        # nothing changing to catch; charging, the load estimate has already
        # failed to notice (a single-phase car at the 6A minimum draws
        # 1.38kW, under the threshold) and every read costs it about two
        # minutes, so the interval is the only brake left.
        interval = self._settings.wallbox_poll_interval_s
        last = self._wallbox_snapshot or {}
        if last.get("vehicle_connected"):
            interval = max(interval, self._settings.wallbox_idle_poll_interval_s)

        if self._wallbox_poll_due(interval):
            self._read_wallbox()
            # The load threshold cannot see a single-phase car at the 6A
            # minimum (1.38kW), so where the reading and the estimate
            # disagree, believe the reading and stop reading.
            if self._charger_drawing(self._wallbox_snapshot):
                self._wallbox_poll_suspended = True
                self._wallbox_quiet_ticks = 0
                return {
                    **self._wallbox_snapshot,
                    "poll_suspended": True,
                    "poll_mode": "gated",
                    "gate_source": self._wallbox_gate_source,
                }
        if self._wallbox_snapshot is None:
            return None
        return {
            **self._wallbox_snapshot,
            "poll_suspended": False,
            "poll_mode": "gated",
            "gate_source": self._wallbox_gate_source,
        }

    def _wallbox_poll_due(self, interval: float) -> bool:
        """Has the charger's own clock come round again?

        Claims the slot as a side effect, so a read that then fails waits
        out the whole interval instead of retrying on the next tick.
        """
        now = time.monotonic()
        if (
            self._wallbox_polled_at is not None
            and now - self._wallbox_polled_at < interval
        ):
            return False
        self._wallbox_polled_at = now
        return True

    def _read_wallbox(self) -> None:
        """Take one reading and keep it, whatever happens.

        read() already turns a failure into an offline snapshot, so reaching
        the handler means something unforeseen - a hostname that stopped
        resolving, say. The charger is the one device on this installation
        that controls nothing, so it is never worth losing a tick over.
        """
        try:
            self._wallbox_snapshot = self._wallbox.as_dict()
        except Exception as exc:
            logger.exception("Unexpected failure while reading the wallbox")
            self._wallbox_snapshot = {
                "online": False,
                "error": str(exc),
                "status_code": None,
                "status_text": None,
                "vehicle_connected": None,
                "charging": None,
                "power_kw": None,
                "total_energy_kwh": None,
                "charge_mode": None,
            }

    @staticmethod
    def _charger_drawing(snapshot: dict | None) -> bool:
        """Is current actually flowing?

        Deliberately not the charger's own "charging" flag: this box reports
        status 3 ("Charging") throughout a pause and for a plugged-in car
        that has finished, with 0 A on every phase. Only the power and the
        phase currents distinguish those from a live charge.
        """
        if not snapshot:
            return False
        if (snapshot.get("power_kw") or 0) > 0:
            return True
        return any((a or 0) > 0 for a in snapshot.get("currents_a") or ())

    def _record_wallbox_event(self, timestamp: str, wallbox: dict) -> None:
        """Append to the charger's event log, but only when something changed.

        The per-poll power already lives in the readings table; what that
        table cannot answer afterwards is when a car was plugged in, when a
        charge actually started, or when the box went quiet - so one row is
        written per transition, with the first tick after a restart recorded
        as a startup snapshot rather than as a transition that may never
        have happened.
        """
        current = {
            "online": wallbox["online"],
            "status_code": wallbox["status_code"],
            "charging": wallbox["charging"],
            "charge_mode": wallbox["charge_mode"],
        }
        previous = self._wallbox_state
        if previous == current:
            return
        self._wallbox_state = current

        if previous is None:
            event = "startup"
            detail = "Service started, wallbox %s" % (
                wallbox["status_text"] if current["online"] else "unreachable"
            )
        elif previous["online"] != current["online"]:
            event = "connection"
            detail = (
                "Wallbox reachable again"
                if current["online"]
                else "Wallbox unreachable: %s" % (wallbox.get("error") or "no answer")
            )
        elif previous["charging"] != current["charging"]:
            event = "charging"
            detail = "Charging started" if current["charging"] else "Charging stopped"
        elif previous["status_code"] != current["status_code"]:
            event = "status"
            detail = "%s -> %s" % (
                STATUS_TEXT.get(previous["status_code"], previous["status_code"]),
                wallbox["status_text"],
            )
        else:
            event = "mode"
            detail = "Charge mode %s -> %s" % (
                previous["charge_mode"] or "?",
                current["charge_mode"] or "?",
            )

        self._store.insert_wallbox_event(
            timestamp=timestamp,
            event=event,
            detail=detail,
            status_code=current["status_code"],
            status_text=wallbox["status_text"],
            charge_mode=current["charge_mode"],
            power_kw=wallbox["power_kw"],
            energy_kwh=wallbox["total_energy_kwh"],
        )


CONVERSION_WINDOW_S = 900


def _pv_string_fields(
    power: tuple[float, float, float, float] | None,
    voltage: tuple[float, float, float, float] | None,
) -> dict:
    """Spread the four MPPT inputs into pv1_kw..pv4_kw and pv1_v..pv4_v.

    The dashboard decides from these which inputs exist at all: an input
    that has produced nothing all window and reports no voltage is not
    wired up, which is a fact about the roof and not something to configure.
    """
    out: dict = {}
    for i in range(4):
        out["pv%d_kw" % (i + 1)] = power[i] if power else None
        out["pv%d_v" % (i + 1)] = voltage[i] if voltage else None
    return out
