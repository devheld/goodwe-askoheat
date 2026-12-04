const TILE_DEFS = [
  { key: "pv_kw", label: "PV Production", unit: "kW", color: "--series-pv" },
  { key: "consumption_kw", label: "Consumption", unit: "kW", color: "--series-cons" },
  { key: "battery_charge_kw", label: "Battery (Charging)", unit: "kW", color: "--series-batt-charge" },
  { key: "battery_discharge_kw", label: "Battery (Discharging)", unit: "kW", color: "--series-batt-discharge" },
  { key: "battery_soc_pct", label: "Battery Charge Level", unit: "%", color: "--series-soc" },
  { key: "grid_import_kw", label: "Grid Import", unit: "kW", color: "--series-grid" },
  { key: "grid_export_kw", label: "Grid Export", unit: "kW", color: "--series-grid-export" },
  {
    key: "balcony_kw",
    label: "Balcony",
    unit: "kW",
    color: "--series-pv",
    // The solar blue, because that is what it is - a second plant, not a
    // different kind of energy. No plug, no tile: for most of this
    // project's life there was no balcony, and a dash would read as a
    // measurement that failed.
    get: (latest) => {
      const bal = latest.balcony;
      if (!bal) return null;
      if (!bal.online) return { value: "-", sub: "The plug did not answer" };
      const watts = (bal.power_kw || 0) * 1000;
      return {
        value: `${fmt(watts, 0)} W`,
        // Against the nameplate: a bare wattage says nothing about
        // whether the thing is working well.
        sub: latest.balcony_nominal_w
          ? `${fmt((100 * watts) / latest.balcony_nominal_w, 0)}% of ${fmt(
              latest.balcony_nominal_w,
              0
            )} W - not in the PV figure`
          : "Not in the PV figure",
      };
    },
  },
  {
    key: "conversion_loss_kw",
    label: "Conversion Loss",
    unit: "W",
    color: "--text-muted",
    // DC in (PV plus battery) minus what leaves the inverter as AC. Lost
    // inside the inverter, so it shows up in no other tile.
    get: (latest) => {
      const loss = latest.conversion_loss_kw;
      if (loss === null || loss === undefined) return null;
      // A 15-minute mean: single reads of the inverter are not taken at
      // the same instant and swing by kilowatts under a switching load.
      const dcIn = latest.conversion_dc_in_kw || 0;
      const parts = ["⌀ 15 min"];
      if (dcIn >= 0.1) parts.push(`${fmt((100 * loss) / dcIn, 1)}% of ${fmt(dcIn, 2)} kW DC in`);
      if (latest.battery_temp_c !== null && latest.battery_temp_c !== undefined)
        parts.push(`battery ${fmt(latest.battery_temp_c, 1)} °C`);
      return { value: `${fmt(loss * 1000, 0)} W`, sub: parts.join(" · ") };
    },
  },
  {
    key: "heatpump_kw",
    label: "Heat Pump",
    unit: "kW",
    color: "--series-heatpump",
    // No meter, no tile: a dash would suggest a reading that failed, and
    // for most of this project's life there was nothing on that feed.
    get: (latest) => {
      const hp = (latest.shelly || {}).heatpump;
      if (!hp || !hp.online) return null;
      return {
        value: `${fmt(hp.total_kw)} kW`,
        // The clamp counts from the day it was fitted, so this is the
        // pump's consumption since then and nothing longer.
        sub:
          hp.import_kwh === null || hp.import_kwh === undefined
            ? ""
            : `${fmt(hp.import_kwh, 1)} kWh since the meter went in`,
      };
    },
  },
];

// These three live on the AskoHeat page, which is already called AskoHeat.
const ASKO_TILE_DEFS = [
  { key: "step", label: "Step (Target)", unit: "/7", color: "--series-step" },
  { key: "heater_load_w", label: "Load (Actual)", unit: "W", color: "--series-load" },
  { key: "askoheat_temp_c", label: "Temperature", unit: "°C", color: "--series-temp" },
];

// SOC the battery has to reach before any surplus is used for heating -
// the battery is charged first (BATTERY_FULL_SOC_PCT in .env). Shown as a
// reference line on the charge level chart, which explains why the heater
// stays off on days when the battery never gets there.
const BATTERY_FULL_SOC_PCT = 95;

// AskoHeat's own temperature limit (its internal thermostat cuts power to
// the heating elements regardless of the commanded step) - shown as a
// reference line on the temperature chart to explain the "step high, load
// 0W" effect.
const ASKOHEAT_MAX_TEMP_C = 65;

const POWER_SERIES_DEFS = [
  { key: "pv_kw", name: "PV", color: "--series-pv" },
  { key: "consumption_kw", name: "Consumption", color: "--series-cons" },
  { key: "battery_charge_kw", name: "Battery Charge", color: "--series-batt-charge" },
  { key: "battery_discharge_kw", name: "Battery Discharge", color: "--series-batt-discharge" },
  // History rows keep the signed meter value, so the split happens here.
  // Drawing it signed under a y axis fixed at 0 is what used to push the
  // line out of the chart and across the card below it.
  { key: "grid_import_kw", name: "Grid Import", color: "--series-grid",
    value: (p) => Math.max(0, -p.grid_kw) },
  { key: "grid_export_kw", name: "Grid Export", color: "--series-grid-export",
    value: (p) => Math.max(0, p.grid_kw) },
  // Null wherever the charger has nothing to say: every row from before it
  // was wired up, and every poll it did not answer. Kept as null rather than
  // folded to 0 so the chart leaves a gap instead of claiming the car was
  // plugged in and drawing nothing.
  { key: "wallbox_power_kw", name: "Wallbox", color: "--series-wallbox",
    value: (p) => (p.wallbox_power_kw === null || p.wallbox_power_kw === undefined
      ? null
      : p.wallbox_power_kw) },
];

let currentHours = 24;

// The window the Power chart is showing, or null for the whole fetched
// range. Both live out here because the chart is rebuilt from scratch every
// 60 seconds and would otherwise snap back while being read.
let powerZoom = null;
let lastHistory = { points: [], hours: 24 };
// The last live payload, kept because the roof chart needs the input names
// from it and is redrawn on the history clock, not the live one.
let lastLatest = {};

// One script, three pages: the dashboard, the AskoHeat page and the
// wallbox page all load this file and each one has only the containers for
// what it shows. So a renderer whose element is not on this page does
// nothing instead of throwing - which is why every one of them starts with
// a lookup that is allowed to come back empty.
function el(id) {
  return document.getElementById(id);
}

function setHidden(node, hidden) {
  if (node) node.hidden = hidden;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function fmt(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return "-";
  return value.toFixed(digits);
}

function renderTiles(containerId, defs, latest) {
  const wrap = el(containerId);
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const def of defs) {
    const tile = document.createElement("div");
    tile.className = "tile";
    let valueText;
    let sub = "";
    let subClass = "sub";
    // A def that brings its own accessor decides both its text and whether
    // it appears at all.
    if (def.get) {
      const got = def.get(latest);
      if (!got) continue;
      valueText = got.value;
      sub = got.sub || "";
    // Otherwise keyed on the unit, not on a list of key names: the list
    // silently dropped every power tile added after it was written.
    } else if (def.unit === "kW") {
      valueText = `${fmt(latest[def.key])} ${def.unit}`;
    } else if (def.key === "battery_soc_pct") {
      valueText = latest.battery_soc_pct === null || latest.battery_soc_pct === undefined
        ? "-"
        : `${fmt(latest.battery_soc_pct, 0)} ${def.unit}`;
      // Don't claim a direction the measurement doesn't show: the
      // battery can hold priority while sitting idle.
      if (latest.battery_state === "charging") {
        sub = `Charging towards ${BATTERY_FULL_SOC_PCT}%`;
      } else if (latest.status === "battery") {
        sub = `Has priority up to ${BATTERY_FULL_SOC_PCT}%`;
      } else if (latest.battery_state === "discharging") {
        sub = "Discharging";
      }
    } else if (def.key === "step") {
      valueText = latest.step === null || latest.step === undefined
        ? "-"
        : `${latest.step}${def.unit}`;
      if (latest.status === "legionella") {
        sub = "Legionella protection (grid)";
        subClass = "sub warning";
      } else if (latest.status === "car") {
        sub = "Held off (car charging)";
        subClass = "sub warning";
      } else if (latest.status === "battery") {
        sub = "Battery has priority";
      } else if (latest.status === "capped") {
        sub = "Not heating (temperature limit)";
        subClass = "sub warning";
      } else if (latest.status === "warm") {
        sub = "Waiting to cool down";
        subClass = "sub warning";
      }
    } else if (def.key === "heater_load_w") {
      // Null whenever there is no reading at all - printing it raw put
      // "null W" on the dashboard.
      valueText = latest.heater_load_w === null || latest.heater_load_w === undefined
        ? "-"
        : `${latest.heater_load_w} ${def.unit}`;
    } else if (def.key === "askoheat_temp_c") {
      valueText = latest.askoheat_temp_c === null || latest.askoheat_temp_c === undefined
        ? "-"
        : `${fmt(latest.askoheat_temp_c, 1)} ${def.unit}`;
    }
    tile.innerHTML = `
      <div class="label"><span class="dot" style="background:${cssVar(def.color)}"></span>${def.label}</div>
      <div class="value">${valueText}</div>
      ${sub ? `<div class="${subClass}">${sub}</div>` : ""}
    `;
    wrap.appendChild(tile);
  }
}

// The roof sides get their own row rather than joining the power tiles:
// their value is only interesting next to each other, and the share of the
// current total is the number the panel is for.
function renderRoof(latest) {
  const title = el("roofTitle");
  const wrap = el("tilesRoof");
  const note = el("roofNote");
  if (!wrap) return;
  const defs = roofDefs(latest);

  // No per-input data at all: an older service, or an inverter that did not
  // answer. Hide the row rather than show empty tiles.
  if (!defs.length || latest[defs[0].key] === undefined) {
    setHidden(title, true);
    setHidden(wrap, true);
    setHidden(note, true);
    return;
  }
  setHidden(title, false);
  setHidden(wrap, false);
  setHidden(note, false);
  wrap.innerHTML = "";

  const total = defs.reduce((sum, d) => sum + (latest[d.key] || 0), 0);
  for (const def of defs) {
    const kw = latest[def.key];
    const volt = latest[def.voltKey];
    let sub;
    if (total > 0.01 && kw !== null && kw !== undefined) {
      // Share of what the roof is making right now, which is the whole
      // point of splitting it - and it is a share of the two sides, not of
      // pv_kw, so the two tiles always add up to 100%.
      sub = `${((kw / total) * 100).toFixed(0)}% of ${fmt(total)} kW`;
    } else if (volt > 20) {
      // Voltage without current: the string is alive, the sun is not on it.
      sub = `${fmt(volt, 0)} V at the input, no production`;
    } else {
      sub = "No production";
    }
    const tile = document.createElement("div");
    tile.className = "tile";
    tile.innerHTML = `
      <div class="label"><span class="dot" style="background:${cssVar(def.color)}"></span>${def.name}</div>
      <div class="value">${fmt(kw)} kW</div>
      <div class="sub">${sub}</div>
    `;
    wrap.appendChild(tile);
  }

  note.textContent =
    "One MPPT input of the inverter per roof side. The inverter keeps no " +
    "energy counter per input, so the split over a day has to be read off " +
    "the chart below: the side that peaks before noon faces east.";
}

// The wallbox panel is rendered by hand rather than through renderTiles:
// its values are a nested object with mixed shapes (triples of phase values,
// a raw-register map, an offline state) that the generic tile renderer has
// no reason to learn about.
function renderWallbox(wb, tariff, meter) {
  // The heading is optional: on the wallbox page the page title is the
  // heading, on a page that lists several sections it is a section title.
  const title = el("wallboxTitle");
  const wrap = el("tilesWallbox");
  const note = el("wallboxNote");
  if (!wrap) return;

  // Hidden only when nothing is watching the charger at all. The clamp
  // meter alone is enough to fill this panel: it measures the car, and
  // everything the charger's own registers add is description.
  const metered = !!(meter && meter.online);
  if (!wb && !metered) {
    setHidden(title, true);
    setHidden(wrap, true);
    setHidden(note, true);
    return;
  }
  setHidden(title, false);
  setHidden(wrap, false);
  setHidden(note, false);
  wrap.innerHTML = "";

  // Notes are collected and written once at the end. They used to be
  // assigned one after another, and the last assignment won - so the line
  // explaining why the panel had frozen was overwritten by the one about
  // the register map.
  const notes = [];

  const tile = (label, value, sub, subClass, color) => {
    const el = document.createElement("div");
    el.className = "tile";
    el.innerHTML = `
      <div class="label"><span class="dot" style="background:${cssVar(color || "--series-wallbox")}"></span>${label}</div>
      <div class="value">${value}</div>
      ${sub ? `<div class="${subClass || "sub"}">${sub}</div>` : ""}
    `;
    wrap.appendChild(el);
  };

  // First, and before every early return below: the clamp on the charger's
  // feed. This is the measurement - 1 W resolution, every tick, whatever
  // the charger is doing - and it carries the plain label for that reason.
  // The charger's own power register gets a qualified one further down.
  if (metered) {
    const amps = (meter.currents_a || []).map((a) => `${fmt(a, 1)} A`).join(" · ");
    tile(
      "Charging Power",
      `${fmt(meter.total_kw)} kW`,
      amps || "Clamp meter on the charger's feed",
      "sub",
      "--series-wallbox-meter"
    );
  }

  // No charger configured, or it has never answered: the clamp is carrying
  // the panel on its own, which is enough for every number that matters.
  if (!wb) {
    notes.push(
      "The charger's Modbus registers are not being read. Power and energy come " +
        "from the clamp meter on its feed, which is where they are measured anyway; " +
        "what is missing is the charger's own description of itself - plug state, " +
        "charge mode, RFID card."
    );
    note.textContent = notes.join(" ");
    return;
  }

  // Restarted while a car was charging, so there is no register snapshot and
  // taking one would interrupt the charge.
  if (wb.awaiting_first_read) {
    tile(
      "Charger Registers",
      "Not read",
      "A car is charging and reading the charger would interrupt it",
      "sub",
      "--series-wallbox"
    );
    notes.push(
      "Every Modbus read drops this charger's current to 0 A for about two minutes, " +
        "so it is left alone while a car draws." +
        (metered
          ? " The power above is unaffected - it is measured on the feed, not asked of the charger."
          : " The panel fills in once the charge finishes.")
    );
    note.textContent = notes.join(" ");
    return;
  }

  if (!wb.online) {
    tile("Charger Registers", "Offline", wb.error || "No answer on Modbus TCP", "sub warning", "--status-error");
    notes.push(
      "The wallbox allows only two Modbus sessions and one is normally taken by the " +
        "SEMS cloud - an offline reading here often just means both slots were busy." +
        (metered ? " The measured power above is not affected." : "")
    );
    note.textContent = notes.join(" ");
    return;
  }

  // Which of the two reading strategies is running, and - for the gated
  // one - which witness is holding the gate. Both are worth naming: the
  // first decides whether a charge can be cut short, the second decides
  // whether the gate can see a charge at all. See Controller._poll_wallbox.
  const GATE = {
    meter: "held by the clamp meter on the charger's feed, which measures the car directly",
    house: "held by the household load above the heater, because the clamp meter is away - " +
      "that estimate cannot see a single-phase car at the 6 A minimum",
    none: "not being answered by anything: the clamp meter is away and the inverter is unreachable",
  };
  if (wb.poll_mode === "direct") {
    notes.push(
      "Reading mode: direct - the charger is read on its interval whatever else is " +
        "happening. On this hardware that can interrupt a charge; it is on to test " +
        "whether a firmware change has fixed that."
    );
  } else {
    notes.push(
      `Reading mode: gated - the charger is left alone while a car draws, ${
        GATE[wb.gate_source] || GATE.none
      }.`
    );
  }

  // Reading the charger cuts the charging current on this hardware, so the
  // poll is suspended while a car draws and these register values stand
  // still. Say so rather than let the panel look stuck.
  if (wb.poll_suspended) {
    notes.push(
      "A car is charging, so the charger is not being read: every Modbus read drops " +
        "the charging current to 0 A for about two minutes on this hardware. The register " +
        "values below are from before the charge started and will refresh once it finishes." +
        (metered ? " The measured power at the top is live throughout." : "")
    );
  } else {
    notes.push(
      "The wallbox allows only two Modbus sessions and one is normally taken by the " +
        "SEMS cloud, so a reading here can fail when both slots are busy."
    );
  }

  // Charging is the one state worth colouring; everything else stays neutral
  // so a glance at the panel shows whether power is actually flowing.
  const statusColor = wb.charging ? "--success" : "--series-wallbox";
  const plugged = wb.vehicle_connected === null ? "" :
    wb.vehicle_connected ? "Vehicle connected" : "Nothing plugged in";
  tile("Status", wb.status_text || "-",
       wb.status_code === null ? plugged : `${plugged} · code ${wb.status_code}`,
       "sub", statusColor);

  // The charger's own account of its power. Kept for the cross-check, not
  // for the number: 0.1 kW steps against the clamp's 1 W, and frozen for
  // the whole of any charge. Labelled so it can never be mistaken for the
  // measurement at the top.
  const amps = wb.currents_a ? wb.currents_a.map((a) => `${fmt(a, 1)} A`).join(" · ") : "";
  tile(
    "Charger's Own Reading",
    wb.power_kw === null ? "-" : `${fmt(wb.power_kw, 1)} kW`,
    amps || "Register 10015, in 0.1 kW steps" + (wb.poll_suspended ? " - stale during a charge" : "")
  );

  const volts = wb.voltages_v ? wb.voltages_v.map((v) => `${fmt(v, 1)} V`).join(" · ") : "-";
  tile("Grid Voltage", volts, "L1 · L2 · L3");

  const energyCost =
    tariff && wb.total_energy_kwh !== null
      ? `${(wb.total_energy_kwh * tariff.import_per_kwh).toFixed(2)} ${tariff.currency} at ${
          tariff.import_per_kwh
        }/kWh`
      : "";
  tile(
    "Total Energy",
    wb.total_energy_kwh === null ? "-" : `${fmt(wb.total_energy_kwh, 1)} kWh`,
    energyCost
  );

  tile("Charge Mode", wb.charge_mode || "-",
       wb.max_power_kw === null ? "" : `Limit ${fmt(wb.max_power_kw, 1)} kW`);

  tile("Hardware", [wb.power_spec, wb.phases].filter(Boolean).join(" · ") || "-",
       wb.phase_switching === null ? "" :
         wb.phase_switching ? "Phase switching enabled" : "Phase switching off");

  tile("RFID Card", wb.rfid_card || "None");

  // There is no documented alarm or error register in the community map, so
  // rather than invent one, the registers that answer but have no known
  // meaning are shown raw. Watching these change while a car charges is how
  // the alarm register would actually be found.
  const diag = wb.diagnostics || {};
  const keys = Object.keys(diag);
  if (keys.length) {
    tile("Undocumented Registers",
         `${keys.length} read`,
         keys.map((k) => `${k}=${diag[k]}`).join("  "),
         "sub mono");
  }

  notes.push(
    "Read-only. Register map is community-derived (evcc) and not confirmed by GoodWe - " +
      "no alarm register is documented, so unknown registers are shown raw above."
  );
  note.textContent = notes.join(" ");
}

// Status codes that mean the surplus is actively being used (shown with the
// "good"/green accent).
const GOOD_STATUSES = new Set(["increasing", "max", "balanced"]);
// Status codes that need attention (shown with the "warning"/amber accent).
const WARNING_STATUSES = new Set(["capped", "warm", "legionella", "car"]);

function renderStatusBanner(latest) {
  const banner = el("statusBanner");
  const text = el("statusBannerText");
  if (!banner || !text) return;
  banner.classList.remove("status-good", "status-warning", "status-error");
  if (!latest.status_text) {
    text.textContent = "No status available yet";
    return;
  }
  text.textContent = latest.status_text;
  if (latest.status === "error") {
    banner.classList.add("status-error");
  } else if (WARNING_STATUSES.has(latest.status)) {
    banner.classList.add("status-warning");
  } else if (GOOD_STATUSES.has(latest.status)) {
    banner.classList.add("status-good");
  }
}

// Every device here can be switched off, unplugged or simply not there
// yet, and the service keeps running without it - so the page has to say
// which ones are answering. The banner above carries one sentence and while
// the inverter is gone that sentence is about the inverter, which left a
// heater that was also off the network nowhere on the page.
const DEVICE_NAMES = {
  inverter: "Inverter",
  askoheat: "AskoHeat",
  wallbox: "Wallbox",
  shelly_grid: "Grid meter",
  shelly_heatpump: "Heat pump meter",
  shelly_wallbox: "Wallbox meter",
};

// One colour per roof side, both validated against the chart surface in
// light and dark mode (scripts/validate_palette.py from the dataviz skill:
// all five checks pass, worst CVD separation dE 26.5). A third input would
// need a third validated colour - it is deliberately not generated here,
// because the two inputs that exist are a fact about the roof and the next
// hue would be a guess.
const ROOF_COLORS = ["--series-roof-a", "--series-roof-b"];

// The series for the roof chart and the tiles, one per name the service
// reports. Keyed exactly like the history columns, so a live row and a
// recorded row are read the same way.
function roofDefs(latest) {
  const names = (latest && latest.pv_string_names) || [];
  return names.slice(0, ROOF_COLORS.length).map((name, i) => ({
    key: `pv${i + 1}_kw`,
    voltKey: `pv${i + 1}_v`,
    name,
    color: ROOF_COLORS[i],
  }));
}

function deviceLine(latest) {
  if (!latest.devices) {
    return latest.battery_charging === undefined ? "" : "Live data";
  }
  const missing = Object.entries(latest.devices)
    .filter(([, d]) => d && !d.online)
    .map(([key]) => DEVICE_NAMES[key] || key);
  if (!missing.length) return "Live data - all devices answering";
  return `Live data - no answer from ${missing.join(", ")}`;
}

function setText(id, value) {
  const node = el(id);
  if (node) node.textContent = value;
}

async function fetchLive() {
  try {
    const res = await fetch("/api/live");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const latest = await res.json();
    lastLatest = latest;
    renderTiles("tiles", TILE_DEFS, latest);
    renderRoof(latest);
    renderTiles("tilesAsko", ASKO_TILE_DEFS, latest);
    renderWallbox(latest.wallbox, latest.tariff, (latest.shelly || {}).wallbox);
    renderStatusBanner(latest);
    // Anything on this page that needs the live payload but is not part of
    // this file - the wallbox page's charging sessions want the tariff.
    if (typeof window.onLiveData === "function") window.onLiveData(latest);
    setText("statusLine", deviceLine(latest));
    setText("lastUpdate", new Date(latest.timestamp).toLocaleString("en-GB"));
    if (latest.poll_interval_s !== undefined) {
      setText("updateInterval", latest.poll_interval_s);
    }
  } catch (err) {
    setText("statusLine", "No live data available (" + err.message + ")");
  }
}

// `hours` is the span actually on screen, not the span that was fetched -
// zoomed into two hours of a 30 day range, every tick would otherwise read
// the same date.
function formatTick(date, hours) {
  if (hours <= 0.5) {
    return date.toLocaleTimeString("en-GB", {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  }
  if (hours <= 24) {
    return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
  if (hours <= 24 * 4) {
    return date.toLocaleString("en-GB", {
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  }
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit" });
}

// Smallest window the chart will zoom to. At roughly one sample a minute,
// two minutes still has points in it; below that the user is just looking at
// the gaps between measurements.
const MIN_ZOOM_MS = 2 * 60 * 1000;

function clampWindow(from, to, lo, hi) {
  // A pointer position measured against a detached element comes back
  // non-finite; null means "no usable window", and every caller skips the
  // event rather than inventing one.
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  let span = Math.max(MIN_ZOOM_MS, to - from);
  span = Math.min(span, hi - lo);
  let a = Math.round(from + (to - from) / 2 - span / 2);
  a = Math.max(lo, Math.min(a, hi - span));
  return { from: a, to: a + span };
}

// Redraws the Power chart from the rows already in hand. Zooming never goes
// back to the server: /api/history hands over every recorded row for the
// range, so the detail is already here, and refetching 37k rows on each
// wheel tick would make the interaction unusable.
// Its own chart rather than two more lines in the Power chart: that one
// already carries seven series, and a line chart stops being readable long
// before nine. The two sides are only interesting against each other
// anyway.
function renderRoofChart() {
  const { points, hours } = lastHistory;
  const card = el("roofChartCard");
  if (!card) return;
  const defs = roofDefs(lastLatest);
  if (!defs.length || !points.length || points[0][defs[0].key] === undefined) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const series = defs.map((def) => ({
    name: def.name,
    color: def.color,
    // Null, not 0, for rows recorded before the per-input columns existed:
    // a gap is honest, a zero would claim the roof made nothing.
    points: points.map((p) => ({
      t: new Date(p.timestamp),
      v: p[def.key] === null || p[def.key] === undefined ? null : p[def.key],
    })),
  }));
  renderLegend(el("roofLegend"), defs);
  renderLineChart(el("roofChartWrap"), series, {
    hours,
    height: 180,
    unit: "kW",
    yMin: 0,
  });
}

// The heat pump, measured on its own feed rather than inferred from the
// house load. Its own card for the same reason the roof sides have one:
// the Power chart is full at seven series, and this is a single line that
// only has to be read against itself.
function renderHeatpump(points, hours) {
  const card = el("heatpumpChartCard");
  if (!card) return;
  // Every row from before the clamp was fitted holds NULL. If that is all
  // there is, the card stays away instead of showing an empty axis.
  if (!points.some((p) => p.heatpump_kw !== null && p.heatpump_kw !== undefined)) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const series = [
    {
      name: "Heat Pump",
      color: "--series-heatpump",
      points: points.map((p) => ({
        t: new Date(p.timestamp),
        v:
          p.heatpump_kw === null || p.heatpump_kw === undefined
            ? null
            : p.heatpump_kw,
      })),
    },
  ];
  // Fixed to what the pump can draw (HEATPUMP_MAX_KW), so the curve says
  // how hard it is working rather than being rescaled to the busiest
  // minute on screen - at which point a quiet night looks like a cold one.
  // Taken as a floor, never a ceiling: anything above it lifts the axis
  // instead of being cut off, so a wrong setting can never hide a peak.
  const ceiling = lastLatest.heatpump_max_kw || 0;
  const opts = { hours, height: 180, unit: "kW", yMin: 0 };
  if (ceiling > 0) {
    let peak = 0;
    for (const p of series[0].points) {
      if (p.v !== null && p.v > peak) peak = p.v;
    }
    // A peak above the ceiling lifts the axis, but not to the peak itself:
    // the chart draws four intervals, so an axis at 2.15 is labelled 0.0,
    // 0.5, 1.1, 1.6, 2.2 and every gridline lands on a number nobody
    // thinks in. Rounded up to a fifth of the ceiling, the lifted axis
    // divides as cleanly as the unlifted one does.
    const step = ceiling / 5;
    const lifted = Math.round(Math.ceil(peak / step) * step * 100) / 100;
    opts.yMax = Math.max(ceiling, lifted);
  }
  renderLineChart(el("heatpumpChartWrap"), series, opts);
  const note = el("heatpumpNote");
  if (note) {
    note.textContent = ceiling > 0
      ? `Measured by its own clamp meter on the pump's feed - not the house ` +
        `load with everything else subtracted off it. The axis is fixed at ` +
        `${fmt(ceiling, 1)} kW so the curve shows how hard the machine is ` +
        `working rather than being rescaled to the busiest minute on screen; ` +
        `a peak above it lifts the axis instead of being cut off.`
      : "Measured by its own clamp meter on the pump's feed - not the house " +
        "load with everything else subtracted off it.";
  }
}

function renderPower() {
  if (!el("powerChartWrap")) return;
  const { points, hours } = lastHistory;
  const powerSeries = POWER_SERIES_DEFS.map((def) => ({
    name: def.name,
    color: def.color,
    points: points.map((p) => ({
      t: new Date(p.timestamp),
      v: def.value ? def.value(p) : p[def.key],
    })),
  }));
  renderLegend(el("powerLegend"), POWER_SERIES_DEFS);
  renderLineChart(el("powerChartWrap"), powerSeries, {
    hours,
    unit: "kW",
    yMin: 0,
    zoom: powerZoom,
    onZoom: (next) => {
      powerZoom = next;
      renderPower();
    },
  });
  renderPowerZoomBar();
}

function renderPowerZoomBar() {
  const bar = el("powerZoomBar");
  const label = el("powerZoomLabel");
  if (!bar || !label) return;
  if (!bar || !label) return;
  if (!powerZoom) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const from = new Date(powerZoom.from);
  const to = new Date(powerZoom.to);
  const minutes = Math.round((powerZoom.to - powerZoom.from) / 60000);
  const span = minutes < 90
    ? `${minutes} min`
    : `${(minutes / 60).toFixed(minutes < 60 * 24 ? 1 : 0)} h`;
  const sameDay = from.toDateString() === to.toDateString();
  const fmtT = (d) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  label.textContent = sameDay
    ? `${from.toLocaleDateString("en-GB")} ${fmtT(from)} - ${fmtT(to)} (${span})`
    : `${from.toLocaleString("en-GB")} - ${to.toLocaleString("en-GB")} (${span})`;
}

// Repeated from chartkit.js, which the three live pages do not load - see
// the comment there for why a chart is measured in pixels rather than drawn
// in a fixed box and scaled to fit.
function chartWidth(container, fallback = 960) {
  const w = container && container.clientWidth ? Math.round(container.clientWidth) : 0;
  return Math.max(w || fallback, 260);
}

// Also repeated from chartkit.js, for the same reason.
function onViewportResize(redraw) {
  let timer = null;
  window.addEventListener("resize", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(redraw, 200);
  });
}

// Renders a multi-series line chart as SVG with a hover crosshair.
// series: [{ name, color, points: [{t: Date, v: number}] }]
function renderLineChart(container, series, opts) {
  const {
    width = chartWidth(container),
    height = 220,
    hours,
    stepped = false,
    unit = "",
    yMin: yMinOpt,
    yMax: yMaxOpt,
    yTickStep,
    yDecimals = 1,
    refLine,
    // {from, to} in epoch ms, or null for the whole fetched range. Passing
    // onZoom is what turns the interaction on, so the other charts on this
    // page keep behaving exactly as before.
    zoom = null,
    onZoom = null,
  } = opts;
  const padL = 44, padR = 12, padT = 12, padB = 24;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const allPoints = series.flatMap((s) => s.points);
  if (allPoints.length === 0) {
    container.innerHTML = '<div class="empty-state">No history data for this time range yet.</div>';
    return;
  }

  // Looped rather than Math.min(...array): each argument of a spread goes
  // on the stack, and 30 days across seven series is a few hundred thousand
  // of them - "Maximum call stack size exceeded", which the page reported as
  // "Failed to load history" and an empty card.
  const extent = (values) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of values) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return [lo, hi];
  };

  const [dataT0, dataT1] = extent(allPoints.map((p) => p.t.getTime()));
  // The zoom window is clamped to the data rather than trusted: a stale
  // window from a wider range would otherwise scroll the chart off its own
  // axis after the range buttons narrowed the fetch.
  const win = zoom ? clampWindow(zoom.from, zoom.to, dataT0, dataT1) : null;
  const tMin = win ? win.from : dataT0;
  const tMax = win ? win.to : dataT1;
  const visibleHours = (tMax - tMin) / 3600000;

  // Scaled to what is on screen, not to the whole fetch. Without this,
  // zooming into a quiet night still measures the axis against a 28kW import
  // spike from the previous afternoon and every line stays flat on the
  // baseline - which is exactly the detail the zoom was supposed to reveal.
  const inWindow = (p) => {
    const t = p.t.getTime();
    return t >= tMin && t <= tMax;
  };

  // A series may be missing values in the middle without being shorter than
  // the others: the tooltip reads every series at the index it found in the
  // first one, so dropping the rows instead would line each series up
  // against the wrong timestamp.
  const known = allPoints.filter((p) => p.v !== null && p.v !== undefined);

  // Y domain: either fixed (e.g. heater step 0-7) or derived from the data
  // with some padding.
  let vMin, vMax;
  if (yMinOpt !== undefined && yMaxOpt !== undefined) {
    // both bounds fixed (e.g. heater step 0-7, temperature 0-90) - no
    // extra padding.
    vMin = yMinOpt;
    vMax = yMaxOpt;
  } else {
    // one or no bound fixed - derive the other one(s) from the data and
    // only pad those.
    // Both come back as +/-Infinity when nothing is known, which the
    // vMin === vMax branch below turns into a plain 0..1 axis.
    const [dataMin, dataMax] = extent(known.filter(inWindow).map((p) => p.v));
    vMin = yMinOpt !== undefined ? yMinOpt : Math.min(0, dataMin);
    vMax = yMaxOpt !== undefined ? yMaxOpt : Math.max(0, dataMax);
    if (!Number.isFinite(vMin)) vMin = 0;
    if (!Number.isFinite(vMax)) vMax = 0;
    if (vMin === vMax) { vMax += 1; }
    const vPad = (vMax - vMin) * 0.1;
    if (yMinOpt === undefined) vMin -= vPad;
    if (yMaxOpt === undefined) vMax += vPad;
  }

  const x = (t) => padL + ((t - tMin) / Math.max(1, tMax - tMin)) * innerW;
  const y = (v) => padT + innerH - ((v - vMin) / (vMax - vMin)) * innerH;

  const gridlineColor = cssVar("--gridline");
  const baselineColor = cssVar("--baseline");
  const mutedColor = cssVar("--text-muted");

  let gridSvg = "";
  if (yTickStep) {
    // Fixed integer steps (e.g. heater step 0,1,2,...,7).
    for (let v = yMinOpt; v <= yMaxOpt + 1e-9; v += yTickStep) {
      const yy = y(v);
      gridSvg += `<line x1="${padL}" x2="${width - padR}" y1="${yy}" y2="${yy}" stroke="${gridlineColor}" stroke-width="1" />`;
      gridSvg += `<text x="${padL - 8}" y="${yy + 4}" text-anchor="end" font-size="11" fill="${mutedColor}">${v.toFixed(yDecimals)}</text>`;
    }
  } else {
    const yTicks = 4;
    // A series that only varies in the third decimal - the charger's 5W
    // standby, say - rounds every tick to the same number, and the dedupe
    // below then leaves an axis with one label and four blank gridlines.
    // Give it enough decimals to tell the ticks apart before deduping.
    let decimals = yDecimals;
    while (decimals < 3) {
      const seen = new Set();
      for (let i = 0; i <= yTicks; i++) {
        seen.add((vMin + ((vMax - vMin) * i) / yTicks).toFixed(decimals));
      }
      if (seen.size > 1) break;
      decimals += 1;
    }
    let lastLabel = null;
    for (let i = 0; i <= yTicks; i++) {
      const v = vMin + ((vMax - vMin) * i) / yTicks;
      const yy = y(v);
      gridSvg += `<line x1="${padL}" x2="${width - padR}" y1="${yy}" y2="${yy}" stroke="${gridlineColor}" stroke-width="1" />`;
      // Two ticks that round to the same number read as a broken axis - a
      // chart flat at zero labelled "1 1 1 0 0". The repeat keeps its
      // gridline and loses its label.
      const label = v.toFixed(decimals);
      if (label !== lastLabel) {
        gridSvg += `<text x="${padL - 8}" y="${yy + 4}" text-anchor="end" font-size="11" fill="${mutedColor}">${label}</text>`;
        lastLabel = label;
      }
    }
  }
  if (vMin <= 0 && vMax >= 0) {
    const zeroY = y(0);
    gridSvg += `<line x1="${padL}" x2="${width - padR}" y1="${zeroY}" y2="${zeroY}" stroke="${baselineColor}" stroke-width="1" />`;
  }

  let refLineSvg = "";
  if (refLine && refLine.value >= vMin && refLine.value <= vMax) {
    const ry = y(refLine.value);
    refLineSvg = `<line x1="${padL}" x2="${width - padR}" y1="${ry}" y2="${ry}" stroke="${mutedColor}" stroke-width="1" stroke-dasharray="4,3" />`;
    if (refLine.label) {
      refLineSvg += `<text x="${width - padR}" y="${ry - 4}" text-anchor="end" font-size="11" fill="${mutedColor}">${refLine.label}</text>`;
    }
  }

  // Five labels fit 960px and nothing like it at phone width, where the
  // same five ran into each other and read as one smear.
  const xTicks = width < 420 ? 3 : width < 700 ? 4 : 5;
  let xAxisSvg = "";
  for (let i = 0; i <= xTicks; i++) {
    const t = tMin + ((tMax - tMin) * i) / xTicks;
    const xx = x(t);
    xAxisSvg += `<text x="${xx}" y="${height - 6}" text-anchor="middle" font-size="11" fill="${mutedColor}">${formatTick(new Date(t), visibleHours)}</text>`;
  }

  function pathFor(points) {
    if (points.length === 0) return "";
    let d = "";
    // `pen` is false whenever the previous point was missing, so the line
    // restarts with a move instead of jumping across the gap. Without it one
    // null produced `L x NaN` and the browser dropped the rest of the path.
    let pen = false;
    points.forEach((p, i) => {
      if (p.v === null || p.v === undefined) {
        pen = false;
        return;
      }
      const xx = x(p.t.getTime());
      const yy = y(p.v);
      if (!pen) {
        d += ` M ${xx} ${yy}`;
      } else if (stepped) {
        const prevY = y(points[i - 1].v);
        d += ` L ${xx} ${prevY} L ${xx} ${yy}`;
      } else {
        d += ` L ${xx} ${yy}`;
      }
      pen = true;
    });
    return d;
  }

  let linesSvg = "";
  for (const s of series) {
    linesSvg += `<path d="${pathFor(s.points)}" fill="none" stroke="${cssVar(s.color)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`;
  }

  const svgId = "chart-" + Math.random().toString(36).slice(2, 9);
  container.innerHTML = `
    <svg class="chart" id="${svgId}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      <defs><clipPath id="clip-${svgId}">
        <rect x="${padL}" y="${padT - 2}" width="${innerW}" height="${innerH + 4}" />
      </clipPath></defs>
      ${gridSvg}
      ${refLineSvg}
      <g clip-path="url(#clip-${svgId})">${linesSvg}</g>
      ${xAxisSvg}
      <g class="hover-layer" style="display:none">
        <line class="crosshair" y1="${padT}" y2="${padT + innerH}" stroke="${mutedColor}" stroke-width="1" stroke-dasharray="3,3" />
      </g>
      <rect class="zoom-band" y="${padT}" height="${innerH}" width="0" x="${padL}"
            fill="${cssVar("--text-primary")}" opacity="0.12" style="display:none" />
      <rect x="${padL}" y="${padT}" width="${innerW}" height="${innerH}" fill="transparent" class="hover-target" />
    </svg>
    <div class="tooltip" style="position:relative;"></div>
  `;

  const svg = container.querySelector("svg");
  const hoverLayer = svg.querySelector(".hover-layer");
  const crosshair = svg.querySelector(".crosshair");
  const target = svg.querySelector(".hover-target");
  const tooltip = document.createElement("div");
  tooltip.style.cssText = `
    position: absolute; pointer-events: none; display: none;
    background: ${cssVar("--surface-1")}; border: 1px solid ${cssVar("--border")};
    border-radius: 8px; padding: 6px 10px; font-size: 12px; color: ${cssVar("--text-primary")};
    box-shadow: 0 2px 8px rgba(0,0,0,0.15); white-space: nowrap; z-index: 10;
  `;
  container.style.position = "relative";
  container.appendChild(tooltip);

  const sortedPoints = series[0].points;

  target.addEventListener("mousemove", (evt) => {
    const rect = svg.getBoundingClientRect();
    const scaleX = width / rect.width;
    const mouseX = (evt.clientX - rect.left) * scaleX;
    const t = tMin + ((mouseX - padL) / innerW) * (tMax - tMin);

    // Only points inside the window: zoomed in, the nearest sample overall
    // can be one that is scrolled off screen, and the crosshair would be
    // drawn outside the plot for a reading the user cannot see.
    let closest = null;
    let minDiff = Infinity;
    for (const p of sortedPoints) {
      const pt = p.t.getTime();
      if (pt < tMin || pt > tMax) continue;
      const diff = Math.abs(pt - t);
      if (diff < minDiff) { minDiff = diff; closest = p; }
    }
    if (!closest) return;
    const idx = sortedPoints.indexOf(closest);
    const xx = x(closest.t.getTime());

    hoverLayer.style.display = "block";
    crosshair.setAttribute("x1", xx);
    crosshair.setAttribute("x2", xx);

    let rows = series
      .map((s) => {
        const p = s.points[idx];
        // No row, or a row the device had nothing to say about - leave the
        // series out of the tooltip rather than print a nonexistent 0.
        if (!p || p.v === null || p.v === undefined) return "";
        return `<div><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${cssVar(s.color)};margin-right:6px;"></span>${s.name}: <b>${p.v.toFixed(2)}${unit}</b></div>`;
      })
      .join("");

    tooltip.innerHTML = `<div style="color:${cssVar("--text-secondary")};margin-bottom:4px;">${closest.t.toLocaleString("en-GB")}</div>${rows}`;
    tooltip.style.display = "block";

    const evtRect = container.getBoundingClientRect();
    let left = ((xx / width) * evtRect.width) + 12;
    if (left + 160 > evtRect.width) left = ((xx / width) * evtRect.width) - 172;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `12px`;
  });

  target.addEventListener("mouseleave", () => {
    hoverLayer.style.display = "none";
    tooltip.style.display = "none";
  });

  if (!onZoom) return;

  // --- zoom -----------------------------------------------------------
  // Three ways in, because none of them is discoverable on its own: drag a
  // span, wheel towards a point, double-click to come back out.
  const band = svg.querySelector(".zoom-band");
  const toTime = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const px = (clientX - rect.left) * (width / rect.width);
    return tMin + ((px - padL) / innerW) * (tMax - tMin);
  };
  let dragFrom = null;

  target.style.cursor = "ew-resize";

  target.addEventListener("mousedown", (evt) => {
    if (evt.button !== 0) return;
    evt.preventDefault();
    dragFrom = toTime(evt.clientX);
    band.style.display = "block";
    tooltip.style.display = "none";
  });

  target.addEventListener("mousemove", (evt) => {
    if (dragFrom === null) return;
    const a = x(Math.min(dragFrom, toTime(evt.clientX)));
    const b = x(Math.max(dragFrom, toTime(evt.clientX)));
    band.setAttribute("x", Math.max(padL, a));
    band.setAttribute("width", Math.max(0, Math.min(b, padL + innerW) - Math.max(padL, a)));
    // The crosshair and tooltip would fight the selection for attention.
    hoverLayer.style.display = "none";
    tooltip.style.display = "none";
  });

  const endDrag = (evt) => {
    if (dragFrom === null) return;
    const to = toTime(evt.clientX);
    const from = dragFrom;
    dragFrom = null;
    band.style.display = "none";
    band.setAttribute("width", 0);
    // A plain click is not a selection - without this every click on the
    // chart would zoom to a zero-width window.
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    if (Math.abs(to - from) < MIN_ZOOM_MS / 4) return;
    const next = clampWindow(Math.min(from, to), Math.max(from, to), dataT0, dataT1);
    if (next) onZoom(next);
  };
  target.addEventListener("mouseup", endDrag);
  // Released outside the plot area: still a finished drag, not a stuck one.
  window.addEventListener("mouseup", endDrag);

  target.addEventListener("wheel", (evt) => {
    evt.preventDefault();
    const focus = toTime(evt.clientX);
    if (!Number.isFinite(focus)) return;
    const factor = evt.deltaY < 0 ? 0.7 : 1 / 0.7;
    const span = (tMax - tMin) * factor;
    if (span >= dataT1 - dataT0) {
      onZoom(null);
      return;
    }
    // Keep whatever is under the pointer under the pointer.
    const share = (focus - tMin) / (tMax - tMin);
    const next = clampWindow(focus - span * share, focus + span * (1 - share), dataT0, dataT1);
    if (next) onZoom(next);
  }, { passive: false });

  target.addEventListener("dblclick", () => onZoom(null));
}

// Maps every controller status code to a display category so the timeline
// and legend stay in sync. "good" = surplus actively used, "battery" = the
// battery is being charged first and heating deliberately waits, "warning" =
// commanded but blocked/not heating, "error" = control failure, "neutral" =
// everything else (off/decreasing/holding, and missing status on old rows
// from before status tracking was added).
const STATUS_CATEGORY = {
  increasing: "good",
  max: "good",
  balanced: "good",
  battery: "battery",
  capped: "warning",
  warm: "warning",
  car: "warning",
  legionella: "legionella",
  error: "error",
};
const STATUS_CATEGORY_COLOR = {
  good: "--success",
  battery: "--series-soc",
  warning: "--status-warning",
  legionella: "--series-wallbox",
  error: "--status-error",
  neutral: "--baseline",
};
const STATUS_LEGEND_DEFS = [
  { name: "Heating from surplus", color: STATUS_CATEGORY_COLOR.good },
  { name: "Charging battery (priority)", color: STATUS_CATEGORY_COLOR.battery },
  { name: "Blocked / not heating", color: STATUS_CATEGORY_COLOR.warning },
  { name: "Legionella protection (grid)", color: STATUS_CATEGORY_COLOR.legionella },
  { name: "Control error", color: STATUS_CATEGORY_COLOR.error },
  { name: "Idle / no surplus", color: STATUS_CATEGORY_COLOR.neutral },
];

function categoryFor(status) {
  return STATUS_CATEGORY[status] || "neutral";
}

// Renders a horizontal colored-segment timeline for the controller's status
// over time, sharing the same time axis convention as renderLineChart so it
// lines up visually with the charts above/below it.
function renderStatusTimeline(container, points, opts) {
  const { width = chartWidth(container), height = 60, hours } = opts;
  const padL = 44, padR = 12, padT = 6, padB = 22;
  const innerW = width - padL - padR;
  const barY = padT;
  const barH = height - padT - padB;

  if (points.length === 0) {
    container.innerHTML = '<div class="empty-state">No history data for this time range yet.</div>';
    return;
  }

  const tMin = points[0].t.getTime();
  const tMax = Math.max(points[points.length - 1].t.getTime(), tMin + 1);
  const x = (t) => padL + ((t - tMin) / (tMax - tMin)) * innerW;

  let segmentsSvg = "";
  points.forEach((p, i) => {
    const startX = x(p.t.getTime());
    const endT = i + 1 < points.length ? points[i + 1].t.getTime() : tMax;
    const endX = Math.max(x(endT), startX + 1);
    const color = cssVar(STATUS_CATEGORY_COLOR[categoryFor(p.status)]);
    segmentsSvg += `<rect x="${startX}" y="${barY}" width="${endX - startX}" height="${barH}" fill="${color}" />`;
  });

  const mutedColor = cssVar("--text-muted");
  // Five labels fit 960px and nothing like it at phone width, where the
  // same five ran into each other and read as one smear.
  const xTicks = width < 420 ? 3 : width < 700 ? 4 : 5;
  let xAxisSvg = "";
  for (let i = 0; i <= xTicks; i++) {
    const t = tMin + ((tMax - tMin) * i) / xTicks;
    xAxisSvg += `<text x="${x(t)}" y="${height - 6}" text-anchor="middle" font-size="11" fill="${mutedColor}">${formatTick(new Date(t), hours)}</text>`;
  }

  container.innerHTML = `
    <svg class="chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      <rect x="${padL}" y="${barY}" width="${innerW}" height="${barH}" rx="3" fill="${cssVar("--gridline")}" />
      ${segmentsSvg}
      ${xAxisSvg}
      <g class="hover-layer" style="display:none">
        <line class="crosshair" y1="${barY}" y2="${barY + barH}" stroke="${mutedColor}" stroke-width="1" stroke-dasharray="3,3" />
      </g>
      <rect x="${padL}" y="${barY}" width="${innerW}" height="${barH}" fill="transparent" class="hover-target" />
    </svg>
  `;

  const svg = container.querySelector("svg");
  const hoverLayer = svg.querySelector(".hover-layer");
  const crosshair = svg.querySelector(".crosshair");
  const target = svg.querySelector(".hover-target");
  const tooltip = document.createElement("div");
  tooltip.style.cssText = `
    position: absolute; pointer-events: none; display: none;
    background: ${cssVar("--surface-1")}; border: 1px solid ${cssVar("--border")};
    border-radius: 8px; padding: 6px 10px; font-size: 12px; color: ${cssVar("--text-primary")};
    box-shadow: 0 2px 8px rgba(0,0,0,0.15); white-space: normal; max-width: 260px; z-index: 10;
  `;
  container.style.position = "relative";
  container.appendChild(tooltip);

  target.addEventListener("mousemove", (evt) => {
    const rect = svg.getBoundingClientRect();
    const scaleX = width / rect.width;
    const mouseX = (evt.clientX - rect.left) * scaleX;
    const t = tMin + ((mouseX - padL) / innerW) * (tMax - tMin);

    let closest = points[0];
    let minDiff = Infinity;
    for (const p of points) {
      const diff = Math.abs(p.t.getTime() - t);
      if (diff < minDiff) { minDiff = diff; closest = p; }
    }
    const xx = x(closest.t.getTime());

    hoverLayer.style.display = "block";
    crosshair.setAttribute("x1", xx);
    crosshair.setAttribute("x2", xx);

    const color = cssVar(STATUS_CATEGORY_COLOR[categoryFor(closest.status)]);
    tooltip.innerHTML = `
      <div style="color:${cssVar("--text-secondary")};margin-bottom:4px;">${closest.t.toLocaleString("en-GB")}</div>
      <div><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${color};margin-right:6px;"></span>${closest.status_text || closest.status || "No status recorded (before this feature)"}</div>
    `;
    tooltip.style.display = "block";

    const evtRect = container.getBoundingClientRect();
    let left = ((xx / width) * evtRect.width) + 12;
    if (left + 260 > evtRect.width) left = ((xx / width) * evtRect.width) - 272;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `4px`;
  });

  target.addEventListener("mouseleave", () => {
    hoverLayer.style.display = "none";
    tooltip.style.display = "none";
  });
}

function renderLegend(container, defs) {
  container.innerHTML = defs
    .map(
      (d) =>
        `<span><span class="swatch" style="background:${cssVar(d.color)}"></span>${d.name}</span>`
    )
    .join("");
}

// Two readings of the same thing, which is the point: the charger's own
// register, which goes quiet during a charge because reading it cuts the
// current, and the clamp on its feed, which does not. Where the purple
// line has a gap and the amber one does not, that is a charge the service
// deliberately did not interrupt.
const WALLBOX_SERIES = [
  { key: "wallbox_power_kw", name: "Reported by the charger", color: "--series-wallbox" },
  { key: "wallbox_meter_kw", name: "Measured at the feed", color: "--series-wallbox-meter" },
];

function renderWallboxChart(points, hours) {
  const wrap = el("wallboxChartWrap");
  if (!wrap) return;
  // A series nobody has any data for is left out entirely rather than
  // drawn as an empty line with a legend entry.
  const defs = WALLBOX_SERIES.filter((d) =>
    points.some((p) => p[d.key] !== null && p[d.key] !== undefined)
  );
  const series = defs.map((d) => ({
    name: d.name,
    color: d.color,
    // Null stays null: a poll nothing answered is a gap, and drawing it as
    // 0 would claim the car was plugged in and idle.
    points: points.map((p) => ({
      t: new Date(p.timestamp),
      v: p[d.key] === null || p[d.key] === undefined ? null : p[d.key],
    })),
  }));
  renderLegend(el("wallboxLegend"), defs);
  renderLineChart(wrap, series, { hours, height: 200, unit: "kW", yMin: 0 });
}

async function fetchHistory(hours) {
  try {
    const res = await fetch(`/api/history?hours=${hours}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const points = data.points;

    lastHistory = { points, hours };
    renderPower();
    renderRoofChart();
    renderHeatpump(points, hours);
    renderWallboxChart(points, hours);
    // The same arrangement as onLiveData above: a page's own file gets a
    // look at the rows this already fetched instead of fetching them
    // again. The balcony page draws its output curve from here.
    if (typeof window.onHistoryData === "function") window.onHistoryData(points, hours);

    // Rows from before the battery-priority logic have no SOC - filtered
    // out rather than drawn as 0, which would look like an empty battery.
    const socSeries = [
      {
        name: "Charge Level",
        color: "--series-soc",
        points: points
          .filter((p) => p.battery_soc_pct !== null && p.battery_soc_pct !== undefined)
          .map((p) => ({ t: new Date(p.timestamp), v: p.battery_soc_pct })),
      },
    ];
    renderChart("socChartWrap", socSeries, {
      hours,
      height: 140,
      unit: "%",
      yMin: 0,
      yMax: 100,
      yDecimals: 0,
      refLine: { value: BATTERY_FULL_SOC_PCT, label: `Heating from ${BATTERY_FULL_SOC_PCT}%` },
    });

    const stepSeries = [
      {
        name: "Step (Target)",
        color: "--series-step",
        points: points.map((p) => ({ t: new Date(p.timestamp), v: p.step })),
      },
    ];
    renderChart("stepChartWrap", stepSeries, {
      hours,
      stepped: true,
      height: 140,
      unit: "",
      yMin: 0,
      yMax: 7,
      yTickStep: 1,
      yDecimals: 0,
    });

    const loadSeries = [
      {
        name: "Load (Actual)",
        color: "--series-load",
        points: points.map((p) => ({ t: new Date(p.timestamp), v: p.heater_load_w })),
      },
    ];
    renderChart("loadChartWrap", loadSeries, {
      hours,
      height: 140,
      unit: "W",
      yMin: 0,
      yDecimals: 0,
    });

    // Keep every point (not just ones with a status) so the time axis lines
    // up with the other charts above/below it - rows from before status
    // tracking existed just render as the neutral/gray category.
    const statusPoints = points.map((p) => ({
      t: new Date(p.timestamp),
      status: p.status,
      status_text: p.status_text,
    }));
    if (el("statusTimelineWrap")) {
      renderLegend(el("statusLegend"), STATUS_LEGEND_DEFS);
      renderStatusTimeline(el("statusTimelineWrap"), statusPoints, { hours });
    }

    const tempSeries = [
      {
        name: "Temperature",
        color: "--series-temp",
        points: points
          .filter((p) => p.askoheat_temp_c !== null && p.askoheat_temp_c !== undefined)
          .map((p) => ({ t: new Date(p.timestamp), v: p.askoheat_temp_c })),
      },
    ];
    renderChart("tempChartWrap", tempSeries, {
      hours,
      height: 140,
      unit: "°C",
      yMin: 0,
      yMax: 90,
      yDecimals: 1,
      refLine: { value: ASKOHEAT_MAX_TEMP_C, label: `Device limit ${ASKOHEAT_MAX_TEMP_C}°C` },
    });
  } catch (err) {
    // The failure is reported in the first chart this page actually has,
    // and the rest are emptied: a page showing yesterday's curve under a
    // failed fetch is worse than an empty one.
    const wraps = [
      "powerChartWrap", "wallboxChartWrap", "stepChartWrap",
      "socChartWrap", "heatpumpChartWrap", "loadChartWrap", "tempChartWrap",
    ].map(el).filter(Boolean);
    for (const [i, wrap] of wraps.entries()) {
      wrap.innerHTML = i === 0
        ? `<div class="empty-state">Failed to load history (${err.message})</div>`
        : "";
    }
  }
}

// Draws into the container if this page has it, and says nothing if not.
function renderChart(id, series, opts) {
  const wrap = el(id);
  if (wrap) renderLineChart(wrap, series, opts);
}

function setupRangeButtons() {
  const zoomReset = el("powerZoomReset");
  if (zoomReset) {
    zoomReset.addEventListener("click", () => {
      powerZoom = null;
      renderPower();
    });
  }

  const row = el("rangeRow");
  if (!row) return;
  row.addEventListener("click", (evt) => {
    const btn = evt.target.closest("button[data-hours]");
    if (!btn) return;
    row.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", "false"));
    btn.setAttribute("aria-pressed", "true");
    currentHours = parseInt(btn.dataset.hours, 10);
    // Picking a range is asking for that range, not for the old window
    // inside it.
    powerZoom = null;
    fetchHistory(currentHours);
  });
}

function main() {
  setupRangeButtons();
  fetchLive();
  fetchHistory(currentHours);
  // Charts are sized to the container at draw time, so a rotated phone has
  // to redraw. Refetching is a local request and rebuilds every series on
  // the page, including the ones assembled inside fetchHistory.
  onViewportResize(() => fetchHistory(currentHours));
  setInterval(fetchLive, 30000);
  setInterval(() => fetchHistory(currentHours), 60000);
}

main();
