import { useState, useEffect, useCallback, useRef, type PointerEvent as ReactPointerEvent } from "react";

const DEFAULT_LOCATION: LocationChoice = {
  name: "Wake Forest",
  region: "Wake Forest, NC",
  latitude: 35.9771,
  longitude: -78.5097,
};
const FAVORITES_STORAGE_KEY = "winter-watch-favorite-locations";
const LOCATION_PROMPTED_STORAGE_KEY = "winter-watch-location-prompted";

interface LocationChoice {
  name: string;
  region: string;
  latitude: number;
  longitude: number;
}

interface GeocodingResult {
  id: number;
  name: string;
  admin1?: string;
  latitude: number;
  longitude: number;
  country_code: string;
}

type PrecipType = "snow" | "ice" | "rain" | "mixed" | "none";

interface HourPoint {
  label: string;
  temp: number;
  precip: number;
  type: PrecipType;
  weatherCode: number;
  precipProbability: number;
  uvIndex: number | null;
  isDaylight: boolean;
  isPast: boolean;
}

type PrecipSelection = "rain" | "mixed" | "snow" | "ice" | "total";
type ChartMode = "precipitation" | "intensity";
type PrecipTotals = Record<PrecipSelection, number>;

interface DayOption {
  key: string;
  label: string;
}

interface DayForecast {
  key: string;
  points: HourPoint[];
  totals: PrecipTotals;
  peakHour: string | null;
  high: number | null;
  low: number | null;
  weatherCode: number;
  precipProbability: number;
}

interface CurrentConditionsData {
  temperature: number;
  feelsLike: number;
  weatherCode: number;
  isDay: boolean;
  uvIndex: number | null;
  currentPrecipitationRate: number;
}

interface PrecipitationQuarterHour {
  time: Date;
  rateInchesPerHour: number;
  type: PrecipType;
}

interface SnowData {
  days: DayForecast[];
  currentConditions: CurrentConditionsData | null;
  nextPrecipitation15Min: PrecipitationQuarterHour[];
  lastUpdated: Date;
}

const PRECIP_COLORS: Record<PrecipType, string> = {
  snow:  "#60a5fa",
  ice:   "#f472b6",
  rain:  "#4ade80",
  mixed: "#c084fc",
  none:  "#1e3a5f",
};

// Keep precipitation type as the hue. Light and medium rates use the
// original type color; heavy and extreme rates are progressively darkened.
function precipitationIntensityShade(type: PrecipType, rateInchesPerHour: number): string {
  const base = PRECIP_COLORS[type];
  if (type === "none" || rateInchesPerHour <= 0) return base;
  const shadeFactor = rateInchesPerHour > 1.0 ? 0.5
    : rateInchesPerHour > 0.3 ? 0.75
    : 1;
  const hex = base.replace("#", "");
  const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  const shaded = channels.map((channel) => Math.round(channel * shadeFactor));
  return `#${shaded.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

const LEGEND_ITEMS: { type: PrecipType; label: string }[] = [
  { type: "rain",  label: "Rain"  },
  { type: "mixed", label: "Mixed" },
  { type: "snow",  label: "Snow"  },
  { type: "ice",   label: "Ice"   },
];

const PRECIP_SELECTIONS: { value: PrecipSelection; label: string }[] = [
  { value: "rain", label: "Rain" },
  { value: "mixed", label: "Mixed" },
  { value: "snow", label: "Snow" },
  { value: "ice", label: "Ice" },
  { value: "total", label: "Total" },
];

function getDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function dateFromKey(key: string): Date {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function getDayOptions(todayKey: string): DayOption[] {
  return Array.from({ length: 16 }, (_, index) => {
    const offset = index - 1;
    const date = dateFromKey(todayKey);
    date.setDate(date.getDate() + offset);
    return {
      key: getDateKey(date),
      label: offset === -1
        ? "Yesterday"
        : offset === 0
          ? "Today"
          : date.toLocaleDateString(undefined, { weekday: "long" }),
    };
  });
}

/**
 * Estimate the chance of measurable precipitation at any point during the day.
 * Consecutive positive-probability hours are grouped into one weather event,
 * because adjacent forecast hours are correlated rather than independent.
 * Within each event, duration adds a diminishing probability increase.
 * Separate event windows are then combined as distinct opportunities.
 */
function estimateDailyPrecipitationProbability(points: HourPoint[]): number {
  if (points.length === 0) return 0;

  const isCompletedDay = points.every((point) => point.isPast);
  const didPrecipitate = points.some((point) => point.precip > 0);
  if (isCompletedDay) return didPrecipitate ? 100 : 0;
  if (points.some((point) => point.isPast && point.precip > 0)) return 100;

  let probabilityOfNoRain = 1;
  let index = 0;

  while (index < points.length) {
    if (points[index].isPast || points[index].precipProbability <= 0) {
      index++;
      continue;
    }

    let eventLength = 0;
    let eventPeakProbability = 0;
    while (
      index < points.length &&
      !points[index].isPast &&
      points[index].precipProbability > 0
    ) {
      eventLength++;
      eventPeakProbability = Math.max(eventPeakProbability, points[index].precipProbability);
      index++;
    }

    // Each additional consecutive hour contributes only one-third of a
    // fully independent opportunity. Four hours therefore count as two
    // effective opportunities: 40% becomes approximately 64%, not 87%.
    const effectiveOpportunities = 1 + Math.min(2, (eventLength - 1) / 3);
    const eventProbability = 1 - Math.pow(
      1 - eventPeakProbability / 100,
      effectiveOpportunities,
    );
    probabilityOfNoRain *= 1 - eventProbability;
  }

  return normalizeProbabilityToFive((1 - probabilityOfNoRain) * 100);
}

function createDayForecast(key: string, points: HourPoint[]): DayForecast {
  const totals: PrecipTotals = { rain: 0, mixed: 0, snow: 0, ice: 0, total: 0 };
  const temperatures = points.map((point) => point.temp);
  const weatherCounts = new Map<number, number>();
  for (const point of points) {
    weatherCounts.set(point.weatherCode, (weatherCounts.get(point.weatherCode) ?? 0) + 1);
  }
  const weatherCode = [...weatherCounts.entries()]
    .sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  for (const point of points) {
    if (point.type === "none") continue;
    totals[point.type] += point.precip;
    totals.total += point.precip;
  }
  const peak = points
    .filter((point) => !point.isPast && point.type === "snow" && point.precip > 0)
    .sort((a, b) => b.precip - a.precip)[0];
  const isCompletedDay = points.length > 0 && points.every((point) => point.isPast);
  const didPrecipitate = points.some((point) => point.precip > 0);

  return {
    key,
    points,
    totals: {
      rain: round1(totals.rain),
      mixed: round1(totals.mixed),
      snow: round1(totals.snow),
      ice: round1(totals.ice),
      total: round1(totals.total),
    },
    peakHour: peak?.label ?? null,
    high: temperatures.length ? Math.round(Math.max(...temperatures)) : null,
    low: temperatures.length ? Math.round(Math.min(...temperatures)) : null,
    weatherCode,
    precipProbability: estimateDailyPrecipitationProbability(points),
  };
}

function WeatherIcon({ code, showRain = false }: { code: number; showRain?: boolean }) {
  const clear = code === 0;
  const partlyCloudy = code === 1 || code === 2;
  const cloudy = code === 3;
  const fog = code === 45 || code === 48;
  const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
  const thunder = code >= 95;
  const rain = showRain || (code >= 51 && code <= 67) || (code >= 80 && code <= 82);
  return (
    <svg viewBox="0 0 48 48" width="34" height="34" fill="none" aria-hidden="true" className="drop-shadow-sm">
      {(clear || partlyCloudy) && <g transform={clear ? "translate(7 8)" : undefined}>
        <g stroke="#f59e0b" strokeWidth="2.6" strokeLinecap="round">
          <path d="M17 2.5v4M17 25.5v4M3.5 16h4M26.5 16h4M7.45 6.45l2.85 2.85M23.7 22.7l2.85 2.85M26.55 6.45 23.7 9.3M10.3 22.7l-2.85 2.85" />
        </g>
        <circle cx="17" cy="16" r="7.8" fill="#fbbf24" stroke="#f59e0b" strokeWidth="1.3" />
        <circle cx="14.5" cy="13.5" r="2.1" fill="#fde68a" opacity="0.75" />
      </g>}
      {(partlyCloudy || cloudy || fog || snow || thunder || rain) && <path d="M13 34h22.2a8.3 8.3 0 0 0 .2-16.6 12 12 0 0 0-22.8-1.1A8.9 8.9 0 0 0 13 34Z" fill="#dbeafe" stroke="#93c5fd" strokeWidth="1.8" strokeLinejoin="round" />}
      {fog && <g stroke="#cbd5e1" strokeWidth="2" strokeLinecap="round"><path d="M9 39h30M14 43h20" /></g>}
      {rain && <g stroke="#60a5fa" strokeWidth="2.8" strokeLinecap="round"><path d="m17 38-2 5M26 38l-2 5M35 38l-2 5" /></g>}
      {snow && <g stroke="#bfdbfe" strokeWidth="1.8" strokeLinecap="round"><path d="M18 38v8M14.5 40l7 4M21.5 40l-7 4M31 38v8M27.5 40l7 4M34.5 40l-7 4" /></g>}
      {thunder && <path d="m25 31-6 9h6l-2 7 9-12h-6l3-4Z" fill="#fbbf24" stroke="#f59e0b" strokeWidth="1" strokeLinejoin="round" />}
    </svg>
  );
}

function getMetricStats(day: DayForecast | null, selection: PrecipSelection) {
  let soFar = 0;
  let stillToCome = 0;
  if (day) {
    for (const point of day.points) {
      const matches = selection === "total"
        ? point.type !== "none"
        : point.type === selection;
      if (!matches) continue;
      if (point.isPast) soFar += point.precip;
      else stillToCome += point.precip;
    }
  }
  const total = round1(soFar + stillToCome);
  return {
    total,
    soFar: round1(soFar),
    stillToCome: round1(stillToCome),
    totalLow: round1(Math.max(0, total * 0.85)),
    totalHigh: round1(total * 1.15),
  };
}

/**
 * Some forecast models provide precipitation probability in multi-hour steps,
 * repeated across hourly timestamps. Treat the midpoint of each repeated run
 * as its source estimate and interpolate between those estimates so the chart
 * does not hold a flat value for the entire model interval.
 *
 * Original values remain unchanged when they are already hourly-varying or
 * when the whole series is constant. Interpolated values are clamped to 0–100.
 */
function normalizeProbabilityToFive(value: number): number {
  const bounded = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  if (bounded <= 4) return 0;
  return Math.min(100, Math.round(bounded / 5) * 5);
}

function interpolateRepeatedProbabilitySteps(values: number[]): number[] {
  if (values.length < 3) return values;

  const runs: Array<{ start: number; end: number; value: number; center: number }> = [];
  for (let i = 0; i < values.length;) {
    const raw = values[i];
    const value = Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 0));
    let end = i;
    while (end + 1 < values.length && values[end + 1] === raw) end++;
    runs.push({ start: i, end, value, center: (i + end) / 2 });
    i = end + 1;
  }

  if (runs.length < 2 || !runs.some((run) => run.end > run.start)) return values;

  const result = values.map((value) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0)));
  for (let r = 0; r < runs.length - 1; r++) {
    const left = runs[r];
    const right = runs[r + 1];
    if (left.value === right.value) continue;

    // Repeated hourly values represent one multi-hour model estimate.
    // Anchor that estimate at the run's midpoint, then interpolate toward
    // the next run's midpoint. This avoids shifting the estimate earlier.
    const from = left.center;
    const to = right.center;
    const span = to - from;
    if (span <= 0) continue;
    for (let i = Math.ceil(from); i <= Math.floor(to); i++) {
      const fraction = (i - from) / span;
      result[i] = Math.round(Math.max(0, Math.min(100, left.value + (right.value - left.value) * fraction)));
    }
  }
  return result;
}

async function fetchSnowData(todayKey: string, latitude: number, longitude: number): Promise<SnowData> {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("current", "temperature_2m,apparent_temperature,weather_code,is_day,precipitation,snowfall");
  url.searchParams.set("forecast_minutely_15", "12");
  url.searchParams.set("hourly", "snowfall,temperature_2m,precipitation,weather_code,precipitation_probability,uv_index");
  url.searchParams.set("minutely_15", "precipitation,snowfall,weather_code");
  url.searchParams.set("daily", "sunrise,sunset");
  url.searchParams.set("temperature_unit", "fahrenheit");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("forecast_days", "15");
  url.searchParams.set("past_days", "1");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error("Weather API failed");
  const json = await res.json();

  const times: string[]  = json.hourly?.time ?? [];
  const snowCm: number[] = json.hourly?.snowfall ?? [];
  const precipMm: number[] = json.hourly?.precipitation ?? [];
  const temps: number[]  = json.hourly?.temperature_2m ?? [];
  const codes: number[]  = json.hourly?.weather_code ?? [];
  const rawProbabilities: number[] = json.hourly?.precipitation_probability ?? [];
  const uvIndices: number[] = json.hourly?.uv_index ?? [];
  const dailyTimes: string[] = json.daily?.time ?? [];
  const sunrises: string[] = json.daily?.sunrise ?? [];
  const sunsets: string[] = json.daily?.sunset ?? [];
  const daylightByDate = new Map(dailyTimes.map((date, index) => [
    date,
    { sunrise: sunrises[index] ? parseApiLocalTime(sunrises[index]) : null, sunset: sunsets[index] ? parseApiLocalTime(sunsets[index]) : null },
  ]));
  const probabilities = interpolateRepeatedProbabilitySteps(rawProbabilities).map(normalizeProbabilityToFive);

  const now = new Date();
  const current = json.current;
  const currentConditions: CurrentConditionsData | null =
    current && Number.isFinite(current.temperature_2m) &&
    Number.isFinite(current.apparent_temperature) && Number.isFinite(current.weather_code)
      ? {
          temperature: current.temperature_2m,
          feelsLike: current.apparent_temperature,
          weatherCode: current.weather_code,
          isDay: current.is_day === 1,
          currentPrecipitationRate: (() => {
            const snow = Number(current.snowfall) || 0;
            const liquid = Number(current.precipitation) || 0;
            return snow > 0 ? cmToInches(snow * 4) : mmToInches(liquid * 4);
          })(),
          uvIndex: (() => {
            if (!times.length || !uvIndices.length) return null;
            let nearest = 0;
            let distance = Infinity;
            for (let i = 0; i < times.length; i++) {
              const delta = Math.abs(parseApiLocalTime(times[i]).getTime() - now.getTime());
              if (delta < distance) { distance = delta; nearest = i; }
            }
            return Number.isFinite(uvIndices[nearest]) ? uvIndices[nearest] : null;
          })(),
        }
      : null;

  const quarterTimes: string[] = json.minutely_15?.time ?? [];
  const quarterPrecip: number[] = json.minutely_15?.precipitation ?? [];
  const quarterSnow: number[] = json.minutely_15?.snowfall ?? [];
  const quarterCodes: number[] = json.minutely_15?.weather_code ?? [];
  const quarterEnd = now.getTime() + 3 * 60 * 60 * 1000;
  const nextPrecipitation15Min: PrecipitationQuarterHour[] = quarterTimes
    .map((value, index) => {
      const time = parseApiLocalTime(value);
      const precipitationMm = quarterPrecip[index] ?? 0;
      const snowfallCm = quarterSnow[index] ?? 0;
      let nearest = 0;
      let distance = Infinity;
      for (let i = 0; i < times.length; i++) {
        const delta = Math.abs(parseApiLocalTime(times[i]).getTime() - time.getTime());
        if (delta < distance) { distance = delta; nearest = i; }
      }
      const type = wmoToPrecipType(quarterCodes[index] ?? 0, temps[nearest] ?? 32, precipitationMm, snowfallCm);
      const rateInchesPerHour = type === "snow"
        ? cmToInches(snowfallCm * 4)
        : type === "none" ? 0 : mmToInches(precipitationMm * 4);
      return { time, rateInchesPerHour, type };
    })
    .filter((point) => point.time.getTime() >= now.getTime() - 60_000 && point.time.getTime() < quarterEnd)
    .slice(0, 12);

  const dayKeys = new Set(getDayOptions(todayKey).map((day) => day.key));
  const groupedPoints = new Map<string, HourPoint[]>();

  for (let i = 0; i < times.length; i++) {
    const key = times[i].slice(0, 10);
    if (!dayKeys.has(key)) continue;
    // Open-Meteo returns wall-clock timestamps in the requested timezone without an offset.
    // Parse them as local time instead of letting Date treat them as UTC.
    const time = parseApiLocalTime(times[i]);
    const temp   = temps[i] ?? 32;
    const hourlySnowCm = snowCm[i] ?? 0;
    const hourlyPrecipMm = precipMm[i] ?? 0;
    const type = wmoToPrecipType(codes[i] ?? 0, temp, hourlyPrecipMm, hourlySnowCm);
    const inches = type === "snow"
      ? cmToInches(hourlySnowCm)
      : type === "none"
        ? 0
        : mmToInches(hourlyPrecipMm);
    const isPast = time <= now;
    const points = groupedPoints.get(key) ?? [];
    points.push({
      label: formatHour(time),
      temp,
      precip: inches,
      type,
      weatherCode: codes[i] ?? 0,
      isDaylight: (() => {
        const sun = daylightByDate.get(key);
        return !!sun?.sunrise && !!sun?.sunset && time >= sun.sunrise && time < sun.sunset;
      })(),
      // Enforce consistency between the hourly amount, displayed condition, and chance.
      // Zero amount always means 0%; positive amounts retain the normalized forecast chance.
      precipProbability: enforceHourlyPrecipitationChance(
        probabilities[i] ?? 0,
        inches,
        codes[i] ?? 0,
        type,
        isPast,
      ),
      uvIndex: Number.isFinite(uvIndices[i]) ? uvIndices[i] : null,
      isPast,
    });
    groupedPoints.set(key, points);
  }

  const days = getDayOptions(todayKey).map((day) =>
    createDayForecast(day.key, groupedPoints.get(day.key) ?? [])
  );
  return { days, currentConditions, nextPrecipitation15Min, lastUpdated: new Date() };
}

function uvRiskLabel(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "Unavailable";
  if (value < 3) return "Low";
  if (value < 6) return "Moderate";
  if (value < 8) return "High";
  if (value < 11) return "Very High";
  return "Extreme";
}

function intensityRateColor(rate: number): string {
  if (rate > 1.0) return "#ec4899";
  if (rate > 0.3) return "#d946ef";
  if (rate > 0.1) return "#a78bfa";
  return "#60a5fa";
}

function wmoConditionLabel(code: number, isDaylight = true): string {
  if (code === 0) return isDaylight ? "Sunny" : "Clear";
  if (code === 1) return isDaylight ? "Mostly sunny" : "Mostly clear";
  if (code === 2) return "Mostly cloudy";
  if (code === 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 95) return "Thunderstorms";
  // The weather code describes precipitation here, not the sky condition.
  // Use a neutral sky description instead of labels such as Drizzle or Light rain.
  if ((code >= 51 && code <= 82) || code === 85 || code === 86) return "Cloudy";
  return "Cloudy";
}

function enforceHourlyPrecipitationChance(
  probability: number,  amount: number,
  code: number,
  type: PrecipType,
  isPast: boolean,
): number {
  if (!(amount > 0)) return 0;
  // Once an hour has passed, any recorded precipitation means it did rain.
  if (isPast) return 100;
  return normalizeProbabilityToFive(probability);
}

function wmoToPrecipType(
  code: number,
  temp: number,
  precipitationMm = 0,
  snowfallCm = 0,
): PrecipType {
  if ([56, 57, 66, 67].includes(code)) return "ice";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 85 && code <= 86) return "snow";
  if (code >= 51 && code <= 65) return temp <= 32 ? "mixed" : "rain";
  if (code >= 80 && code <= 82) return temp <= 32 ? "mixed" : "rain";

  // The amount feed is authoritative for whether precipitation is plotted.
  // Some forecast hours can carry a positive amount while the condition code
  // says clear/cloudy; do not silently discard those measured forecast amounts.
  if (snowfallCm > 0) return "snow";
  if (precipitationMm > 0) return temp <= 32 ? "mixed" : "rain";
  return "none";
}

function cmToInches(cm: number)  { return cm * 0.393701; }
function mmToInches(mm: number)  { return mm * 0.0393701; }
function round1(n: number)       { return Math.round(n * 10) / 10; }
function parseApiLocalTime(value: string): Date {
  const [datePart, timePart = "00:00"] = value.split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = timePart.split(":").map(Number);
  return new Date(year, month - 1, day, hour, minute);
}

function formatHour(d: Date)     { return d.toLocaleTimeString([], { hour: "numeric", hour12: true }); }
function formatTime(d: Date)     { return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true }); }

// ── Chart layout ─────────────────────────────────────────────────────────────
const VW = 320, VH = 158;
const LP = 56, RP = 34, TP = 10, BP = 28;
const CW = VW - LP - RP;
const CH = VH - TP - BP;
const MAX_PRECIP = 0.7;

function ptX(i: number, n: number) { return LP + (i / (n - 1)) * CW; }
function tempY(t: number, min: number, max: number) {
  return TP + (1 - (t - min) / (max - min)) * CH;
}
function precipY(p: number) {
  // Zero precipitation sits on the bottom baseline; increasing amounts rise upward.
  const normalized = Math.max(0, Math.min(p, MAX_PRECIP)) / MAX_PRECIP;
  return TP + CH * (1 - normalized);
}

// Catmull-Rom control points for smooth bezier segments
function catmullControlPoints(pts: {x:number; y:number}[], i: number) {
  const p0 = pts[Math.max(0, i - 1)];
  const p1 = pts[i];
  const p2 = pts[i + 1];
  const p3 = pts[Math.min(pts.length - 1, i + 2)];
  // Keep each curve between its hourly endpoints so smoothing never creates
  // exaggerated peaks or dips beyond the actual forecast values.
  const lowY = Math.min(p1.y, p2.y);
  const highY = Math.max(p1.y, p2.y);
  const clampY = (value: number) => Math.max(lowY, Math.min(highY, value));
  return {
    cp1: {
      x: p1.x + (p2.x - p0.x) / 6,
      y: clampY(p1.y + (p2.y - p0.y) / 6),
    },
    cp2: {
      x: p2.x - (p3.x - p1.x) / 6,
      y: clampY(p2.y - (p3.y - p1.y) / 6),
    },
  };
}

function smoothPath(pts: {x:number; y:number}[]): string {
  if (pts.length < 2) return "";
  let d = `M ${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const { cp1, cp2 } = catmullControlPoints(pts, i);
    d += ` C ${f(cp1.x)} ${f(cp1.y)}, ${f(cp2.x)} ${f(cp2.y)}, ${f(pts[i+1].x)} ${f(pts[i+1].y)}`;
  }
  return d;
}

// Map Fahrenheit temperatures to a cool-to-warm color scale.
function temperatureColor(temp: number): string {
  const stops = [
    { temp: 10, color: [59, 130, 246] },
    { temp: 25, color: [34, 211, 238] },
    { temp: 40, color: [45, 212, 191] },
    { temp: 55, color: [250, 204, 21] },
    { temp: 70, color: [251, 146, 60] },
    { temp: 85, color: [239, 68, 68] },
  ];
  const bounded = Math.max(stops[0].temp, Math.min(stops[stops.length - 1].temp, temp));
  const upperIndex = stops.findIndex((stop) => stop.temp >= bounded);
  if (upperIndex <= 0) return `rgb(${stops[0].color.join(",")})`;
  const lower = stops[upperIndex - 1];
  const upper = stops[upperIndex];
  const ratio = (bounded - lower.temp) / (upper.temp - lower.temp);
  const rgb = lower.color.map((channel, index) => Math.round(channel + (upper.color[index] - channel) * ratio));
  return `rgb(${rgb.join(",")})`;
}

function f(n: number) { return n.toFixed(2); }

// ── Weather Chart ─────────────────────────────────────────────────────────────
function WeatherChart({ points, mode, dailyProbability }: { points: HourPoint[]; mode: ChartMode; dailyProbability: number }) {
  const [selectedHourIndex, setSelectedHourIndex] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const selectedHour = points[Math.min(selectedHourIndex, Math.max(0, points.length - 1))];
  const selectHourFromPointer = (event: ReactPointerEvent<SVGRectElement>) => {
    // Convert the pointer from screen pixels into the SVG viewBox coordinate
    // system. This accounts for SVG scaling, letterboxing, and responsive width.
    const svg = event.currentTarget.ownerSVGElement;
    const screenMatrix = svg?.getScreenCTM();
    if (!svg || !screenMatrix) return;
    const pointer = svg.createSVGPoint();
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    const svgPoint = pointer.matrixTransform(screenMatrix.inverse());
    const ratio = Math.max(0, Math.min(1, (svgPoint.x - LP) / CW));
    setSelectedHourIndex(Math.round(ratio * Math.max(0, points.length - 1)));
  };
  const n = points.length;
  const hasGraphData = n >= 2;

  // Fit the temperature axis to this selected day's forecast high and low.
  // A little padding keeps the line away from the chart edges, even on mild days.
  const dayLow = points.length ? Math.min(...points.map((point) => point.temp)) : 0;
  const dayHigh = points.length ? Math.max(...points.map((point) => point.temp)) : 1;
  const rawRange = Math.max(dayHigh - dayLow, 2);
  const padding = Math.max(2, rawRange * 0.15);
  const tempMin = Math.floor((dayLow - padding) / 2) * 2;
  const tempMax = Math.ceil((dayHigh + padding) / 2) * 2;
  const tempTicks = Array.from({ length: 5 }, (_, index) =>
    tempMin + ((tempMax - tempMin) * index) / 4
  );
  const tempPts = hasGraphData
    ? points.map((p, i) => ({ x: ptX(i, n), y: tempY(p.temp, tempMin, tempMax) }))
    : [];
  // Plot hourly precipitation probability in 5-percentage-point increments.
  // Values at or below 4% are treated as 0%; all other values round to the
  // nearest 5% so the graph and selected-hour data card always agree.
  const precipPts = hasGraphData
    ? points.map((point, i) => ({
        x: ptX(i, n),
        y: TP + CH - (CH * Math.max(0, Math.min(100, point.precipProbability))) / 100,
      }))
    : [];
  const noPrecipitationColor = "#d1d5db";
  // Classify intensity by hourly precipitation rate (inches/hour).
  // Extreme is reserved for exceptional cloudburst-level rates, not an ordinary
  // wet day with a moderate daily total.
  const intensityFor = (amount: number): { label: string } | null => {
    if (amount <= 0) return null;
    if (amount > 1.0) return { label: "Extreme" };
    if (amount > 0.3) return { label: "Heavy" };
    if (amount > 0.1) return { label: "Medium" };
    return { label: "Light" };
  };

  // Scale intensity colors relative to the strongest hourly rate on this day.
  // This guarantees the day's peak reaches pink, even when the forecast peak
  // is modest and would otherwise remain blue under fixed absolute thresholds.
  const lastPastIdx = points.reduce((acc, p, i) => (p.isPast ? i : acc), -1);
  const nowX = lastPastIdx >= 0 && lastPastIdx < n - 1
    ? ptX(lastPastIdx + 0.5, n)
    : -1;
  const pastEndX = lastPastIdx >= 0
    ? (nowX > LP ? nowX : LP + CW)
    : LP;

  const xAxisTicks = [0, 4, 8, 12, 16, 20].filter((i) => i < n);

  return (
    <div className="relative w-full">
      <div className="hourly-weather-chart-wrap">
        {selectedHour && isScrubbing && (
          <div
            className="pointer-events-none absolute top-0 z-10 min-w-[104px] -translate-x-1/2 rounded-lg border border-white/25 bg-slate-400/20 px-2.5 py-1.5 text-center text-white shadow-lg backdrop-blur-sm"
            style={{ left: `${(ptX(Math.min(selectedHourIndex, n - 1), n) / VW) * 100}%` }}
          >
            <p className="text-sm font-bold leading-tight">{selectedHour.label}</p>
            {mode === "intensity" ? (
              <>
                <p className="text-sm font-semibold leading-tight">{intensityFor(selectedHour.precip)?.label ?? "No precipitation"}</p>
                <p className="mt-0.5 whitespace-nowrap text-[10px] text-slate-200">{Math.round(selectedHour.temp)}° · {Math.round(selectedHour.precipProbability)}%</p>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold leading-tight">{Math.round(selectedHour.precipProbability)}%</p>
                <p className="mt-0.5 whitespace-nowrap text-[10px] text-slate-200">{wmoConditionLabel(selectedHour.weatherCode, selectedHour.isDaylight)} · {Math.round(selectedHour.temp)}°</p>
                <p className="whitespace-nowrap text-[10px] text-slate-200">UV {selectedHour.uvIndex == null ? "—" : Math.round(selectedHour.uvIndex)} · {uvRiskLabel(selectedHour.uvIndex)}</p>
              </>
            )}
          </div>
        )}
    <svg className="hourly-weather-chart" viewBox={`0 0 ${VW} ${VH}`} width="100%" preserveAspectRatio="xMidYMid meet" style={{ overflow: "visible" }}>
      <defs>
        <clipPath id="chart-plot-clip">
          <rect x={LP} y={TP} width={CW} height={CH} />
        </clipPath>
        <linearGradient id="temperature-gradient" gradientUnits="userSpaceOnUse" x1={LP} y1="0" x2={LP + CW} y2="0">
          {points.map((point, index) => (
            <stop key={`temperature-stop-${index}`} offset={`${(index / Math.max(1, points.length - 1)) * 100}%`} stopColor={temperatureColor(point.temp)} />
          ))}
        </linearGradient>
        <pattern id="no-graph-hatch" patternUnits="userSpaceOnUse" width="10" height="10" patternTransform="rotate(45)">
          <line vectorEffect="non-scaling-stroke" x1="0" y1="0" x2="0" y2="10" stroke="#9ca3af" strokeWidth="2" opacity="0.42" />
        </pattern>
      </defs>

      {/* Shade the historical chart area without changing either line color */}
      {pastEndX > LP && (
        <rect x={LP} y={TP} width={pastEndX - LP} height={CH}
          fill="#94a3b8" opacity="0.18" />
      )}

      {/* Horizontal grid lines */}
      {mode === "intensity" ? (
        Array.from({ length: 4 }, (_, index) => {
          // Keep the Light guide at its current height and distribute the
          // remaining guides evenly upward so Extreme returns to the top.
          const lightY = TP + (CH * 7 / 8) - 1.25;
          const y = TP + (index * (lightY - TP) / 3);
          return <line vectorEffect="non-scaling-stroke" key={`intensity-grid-${index}`}
            x1={LP} y1={y} x2={LP + CW} y2={y}
            stroke="#1e3a5f" strokeWidth="0.75" strokeDasharray="4,4" />;
        })
      ) : tempTicks.map((t) => (
        <line vectorEffect="non-scaling-stroke" key={t} x1={LP} y1={tempY(t, tempMin, tempMax)} x2={LP + CW} y2={tempY(t, tempMin, tempMax)}
          stroke="#1e3a5f" strokeWidth="0.75" strokeDasharray="4,4" />
      ))}

      {/* "Now" divider */}
      {nowX > 0 && (
        <>
          <line vectorEffect="non-scaling-stroke" x1={nowX} y1={TP - 4} x2={nowX} y2={TP + CH + 4}
            stroke="#cbd5e1" strokeWidth="0.8" strokeDasharray="3,3" opacity="0.35" />
          <text x={nowX + 3} y={TP + 8} fontSize="6.5" fill="#94a3b8" opacity="0.9">Now</text>
        </>
      )}

      {/* Precipitation line or hourly intensity bars */}
      {mode === "precipitation" && hasGraphData && points.map((p, i) => {
        if (i === n - 1) return null;
        const next = points[i + 1];
        const hasProbability = p.precipProbability > 0 || next.precipProbability > 0;
        const knownSegmentType = p.precip > 0 ? p.type : next.precip > 0 ? next.type : p.type !== "none" ? p.type : next.type;
        // A rain probability can exist while the hourly weather code is clear.
        // In that probability-only case, use the rain color rather than grey.
        const segmentType: PrecipType = knownSegmentType !== "none" ? knownSegmentType : hasProbability ? "rain" : "none";
        // Keep precipitation-chance changes angular: connect each hourly value
        // with a straight diagonal segment and preserve a sharp corner at every hour.
        const segPath = `M ${f(precipPts[i].x)} ${f(precipPts[i].y)} L ${f(precipPts[i+1].x)} ${f(precipPts[i+1].y)}`;
        const isHistoricalSegment = p.isPast && next.isPast;
        const baseline = TP + CH;
        const areaPath = `${segPath} L ${f(precipPts[i + 1].x)} ${f(baseline)} L ${f(precipPts[i].x)} ${f(baseline)} Z`;
        if (p.precip <= 0 && next.precip <= 0) {
          return <path vectorEffect="non-scaling-stroke" key={`pr-dry-${i}`} d={segPath} fill="none"
            stroke={hasProbability && segmentType !== "none" ? PRECIP_COLORS[segmentType] : noPrecipitationColor}
            strokeWidth="2.4" strokeLinecap={isHistoricalSegment ? "round" : "butt"}
            strokeLinejoin="round" strokeDasharray={isHistoricalSegment ? "7 5" : undefined}
            opacity={isHistoricalSegment ? 0.75 : 1}
            clipPath="url(#chart-plot-clip)" />;
        }
        return (
          <g key={`pr-${i}`} clipPath="url(#chart-plot-clip)">
            <path d={areaPath} fill={PRECIP_COLORS[segmentType]} opacity="0.16" />
            <path vectorEffect="non-scaling-stroke" d={segPath} fill="none"
              stroke={PRECIP_COLORS[segmentType]}
              strokeWidth="2.4" strokeLinecap={isHistoricalSegment ? "round" : "butt"}
              strokeLinejoin="round" strokeDasharray={isHistoricalSegment ? "7 5" : undefined}
              opacity={isHistoricalSegment ? 0.75 : 1} />
          </g>
        );
      })}
      {mode === "intensity" && hasGraphData && <g clipPath="url(#chart-plot-clip)">
        {points.map((point, i) => {
        const intensity = intensityFor(point.precip);
        if (!intensity) return null;
        // Scale bar height continuously with hourly precipitation amount.
        // The label tiers remain separate so the graph keeps its Light–Extreme guide.
        const barHeight = Math.max(2, CH * Math.min(point.precip / 1.0, 1));
        const hourlySpacing = CW / (n - 1);
        const barWidth = Math.min(8, hourlySpacing * 0.68);
        // Keep every hour equally spaced while leaving half a bar-width at each edge.
        const barCenterX = LP + barWidth / 2
          + (i / (n - 1)) * (CW - barWidth);
        return <rect key={`intensity-${i}`}
          x={barCenterX - barWidth / 2} y={TP + CH - barHeight}
          width={barWidth} height={barHeight} rx="1.2"
          fill={precipitationIntensityShade(point.type, point.precip)} opacity="0.98" />;
        })}
      </g>}
      {mode === "intensity" && hasGraphData && points.every((point) => point.precip <= 0) && (
        <text x={LP + CW / 2} y={TP + CH / 2}
          textAnchor="middle" dominantBaseline="middle"
          fontSize="10" fontWeight="600" fill="#cbd5e1">
          No precipitation expected
        </text>
      )}
      {mode === "intensity" && ["Extreme", "Heavy", "Medium", "Light"].map((label, index) => {
        const lightY = TP + (CH * 7 / 8) + 1.25;
        const y = TP + 2.5 + (index * (lightY - TP - 2.5) / 3);
        return <text key={label} x={LP - 5} y={y} textAnchor="end"
          fontSize="6.5" fill="#cbd5e1" opacity="0.9">{label}</text>;
      })}

      {/* Temperature line: draw the solid future section first, then the historical
          dashed section on top. Rounded dash caps remain visible at the transition. */}
      {mode === "precipitation" && hasGraphData && (() => {
        const buildTemperaturePath = (startIndex: number, endIndex: number) => {
          if (endIndex <= startIndex) return "";
          let path = `M ${f(tempPts[startIndex].x)} ${f(tempPts[startIndex].y)}`;
          for (let i = startIndex; i < endIndex; i++) {
            const { cp1, cp2 } = catmullControlPoints(tempPts, i);
            path += ` C ${f(cp1.x)} ${f(cp1.y)}, ${f(cp2.x)} ${f(cp2.y)}, ${f(tempPts[i + 1].x)} ${f(tempPts[i + 1].y)}`;
          }
          return path;
        };
        const historicalEnd = lastPastIdx;
        const historicalPath = historicalEnd >= 1 ? buildTemperaturePath(0, historicalEnd) : "";
        const futureStart = Math.max(0, historicalEnd);
        let futurePath = "";
        if (futureStart < n - 1) {
          const { cp1, cp2 } = catmullControlPoints(tempPts, futureStart);
          const p0 = tempPts[futureStart];
          const p3 = tempPts[futureStart + 1];
          // Leave a small clear gap after the rounded historical dash cap.
          // This prevents the future stroke from covering the cap at the join.
          const t = Math.min(0.35, 2.5 / Math.max(1, p3.x - p0.x));
          const mix = (a: { x: number; y: number }, b: { x: number; y: number }, ratio: number) => ({
            x: a.x + (b.x - a.x) * ratio,
            y: a.y + (b.y - a.y) * ratio,
          });
          const a = mix(p0, cp1, t);
          const b = mix(cp1, cp2, t);
          const c = mix(cp2, p3, t);
          const d = mix(a, b, t);
          const e = mix(b, c, t);
          const start = mix(d, e, t);
          futurePath = `M ${f(start.x)} ${f(start.y)} C ${f(e.x)} ${f(e.y)}, ${f(c.x)} ${f(c.y)}, ${f(p3.x)} ${f(p3.y)}`;
          for (let i = futureStart + 1; i < n - 1; i++) {
            const controls = catmullControlPoints(tempPts, i);
            futurePath += ` C ${f(controls.cp1.x)} ${f(controls.cp1.y)}, ${f(controls.cp2.x)} ${f(controls.cp2.y)}, ${f(tempPts[i + 1].x)} ${f(tempPts[i + 1].y)}`;
          }
        }
        return (
          <>
            {futurePath && (
              <g>
                <path vectorEffect="non-scaling-stroke" d={futurePath} fill="none"
                  stroke="#071426" strokeWidth="5" strokeLinejoin="round" strokeLinecap="butt" opacity="0.95" />
                <path vectorEffect="non-scaling-stroke" d={futurePath} fill="none"
                  stroke="url(#temperature-gradient)" strokeWidth="2.8"
                  strokeLinejoin="round" strokeLinecap="butt" />
              </g>
            )}
            {historicalPath && (
              <g>
                <path vectorEffect="non-scaling-stroke" d={historicalPath} fill="none"
                  stroke="#071426" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round"
                  strokeDasharray="7 5" opacity="0.75" />
                <path vectorEffect="non-scaling-stroke" d={historicalPath} fill="none"
                  stroke="url(#temperature-gradient)" strokeWidth="2.8"
                  strokeLinejoin="round" strokeLinecap="round" strokeDasharray="7 5" opacity="0.75" />
              </g>
            )}
          </>
        );
      })()}

      {/* Left Y axis — temperature */}
      {mode === "precipitation" && tempTicks.map((t) => (
        <text key={`tl-${t}`} x={LP - 4} y={tempY(t, tempMin, tempMax) + 2.5}
          textAnchor="end" fontSize="7" fill="#bae6fd" opacity="0.9">{Math.round(t)}°</text>
      ))}

      {/* Right Y axis — hourly precipitation probability, from 0% to 100% */}
      {mode === "precipitation" && [0, 25, 50, 75, 100].map((percent) => (
        <text key={`pr-${percent}`} x={LP + CW + 4}
          y={Math.max(TP + 4, Math.min(TP + CH - 4, TP + CH - (CH * percent) / 100))}
          dominantBaseline="middle" textAnchor="start" fontSize="7"
          fill="#60a5fa" opacity="0.9">{percent}%</text>
      ))}

      {/* X axis labels */}      {hasGraphData && xAxisTicks.map((i) => (
        <text key={`xl-${i}`} x={f(ptX(i, n))} y={VH - 4}
          textAnchor="middle" fontSize="7" fill="#64748b">{points[i].label}</text>
      ))}

      {!hasGraphData && (
        <>
          <rect x={LP} y={TP} width={CW} height={CH} fill="#64748b" opacity="0.18" />
          <rect x={LP} y={TP} width={CW} height={CH} fill="url(#no-graph-hatch)" />
          <text x={LP + CW / 2} y={TP + CH / 2} textAnchor="middle" dominantBaseline="middle"
            fontSize="10" fontWeight="700" fill="#e2e8f0" stroke="#0b1628" strokeWidth="2.5" paintOrder="stroke">
            No Graph Data Available
          </text>
        </>
      )}

      {hasGraphData && isScrubbing && (
        <g pointerEvents="none"
          transform={`translate(${ptX(Math.min(selectedHourIndex, n - 1), n)} 0)`}
          style={{ transition: "transform 90ms cubic-bezier(0.22, 1, 0.36, 1)" }}>
          <line x1="0" y1={TP} x2="0" y2={TP + CH}
            stroke={selectedHour && selectedHour.type !== "none"
              ? mode === "intensity"
                ? precipitationIntensityShade(selectedHour.type, selectedHour.precip)
                : PRECIP_COLORS[selectedHour.type]
              : selectedHour && selectedHour.precipProbability > 0
                ? PRECIP_COLORS.rain
                : noPrecipitationColor}
            strokeWidth="1.2" opacity="1" />
          <circle cx="0"
            cy={mode === "intensity" ? Math.max(TP, Math.min(TP + CH, TP + CH - Math.max(0, CH * Math.min((selectedHour?.precip ?? 0) / 1.0, 1)))) : Math.max(TP, Math.min(TP + CH, tempPts[selectedHourIndex]?.y ?? TP + CH / 2))}
            r="4.5"
            fill={selectedHour && selectedHour.type !== "none"
              ? mode === "intensity"
                ? precipitationIntensityShade(selectedHour.type, selectedHour.precip)
                : PRECIP_COLORS[selectedHour.type]
              : selectedHour && selectedHour.precipProbability > 0
                ? PRECIP_COLORS.rain
                : noPrecipitationColor}
            stroke="#0b1628" strokeWidth="1.5" />
        </g>
      )}
      {hasGraphData && <rect x={LP} y={TP} width={CW} height={CH}
        fill="transparent" style={{ cursor: "ew-resize", touchAction: "none" }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setIsScrubbing(true);
          selectHourFromPointer(event);
        }}
        onPointerMove={(event) => { if (event.buttons > 0) selectHourFromPointer(event); }}
        onPointerUp={() => setIsScrubbing(false)}
        onPointerCancel={() => setIsScrubbing(false)}
        onLostPointerCapture={() => setIsScrubbing(false)}
        role="slider" aria-label="Select forecast hour" aria-valuemin={0}
        aria-valuemax={n - 1} aria-valuenow={selectedHourIndex} />}
      {/* Axes */}
      <line vectorEffect="non-scaling-stroke" x1={LP} y1={TP} x2={LP} y2={TP + CH} stroke="#94a3b8" strokeWidth="1" />
      <line vectorEffect="non-scaling-stroke" x1={LP + CW} y1={TP} x2={LP + CW} y2={TP + CH} stroke="#94a3b8" strokeWidth="1" />
      {/* Navy bottom edge completes the chart outline; dry hours use the separate grey line above it. */}
      <line vectorEffect="non-scaling-stroke" x1={LP} y1={TP + CH} x2={LP + CW} y2={TP + CH} stroke="#94a3b8" strokeWidth="1" />
      <line vectorEffect="non-scaling-stroke" x1={LP} y1={TP} x2={LP + CW} y2={TP} stroke="#94a3b8" strokeWidth="1" />
    </svg>
      </div>
    </div>
  );
}

// ── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const [data, setData] = useState<SnowData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [todayKey, setTodayKey] = useState(() => getDateKey(new Date()));
  const [selectedDayKey, setSelectedDayKey] = useState(() => getDateKey(new Date()));
  const [precipSelection, setPrecipSelection] = useState<PrecipSelection>("total");
  const [chartMode, setChartMode] = useState<ChartMode>("precipitation");
  const [location, setLocation] = useState<LocationChoice>(DEFAULT_LOCATION);
  const [favorites, setFavorites] = useState<LocationChoice[]>(() => {
    try {
      const saved = localStorage.getItem(FAVORITES_STORAGE_KEY);
      return saved ? JSON.parse(saved) as LocationChoice[] : [];
    } catch {
      return [];
    }
  });
  const [searchText, setSearchText] = useState("");
  const [searchResults, setSearchResults] = useState<LocationChoice[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [locationStatus, setLocationStatus] = useState("Using default location");
  const [isCurrentLocation, setIsCurrentLocation] = useState(false);
  const locationSelectionRef = useRef(0);
  const requestIdRef = useRef(0);

  const dayOptions = getDayOptions(todayKey);
  const selectedDay = data?.days.find((day) => day.key === selectedDayKey) ?? null;
  const metrics = getMetricStats(selectedDay, precipSelection);
  const isTodaySelected = selectedDayKey === todayKey;
  const yesterdayDate = dateFromKey(todayKey);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const isYesterdaySelected = selectedDayKey === getDateKey(yesterdayDate);
  const metricName = precipSelection === "total"
    ? "Precipitation"
    : precipSelection === "mixed"
      ? "Mixed Precipitation"
      : PRECIP_SELECTIONS.find((option) => option.value === precipSelection)?.label ?? "Snow";

  const load = useCallback(async (showLoading = true) => {
    const requestId = ++requestIdRef.current;
    if (showLoading) setLoading(true);
    try {
      const nextData = await fetchSnowData(todayKey, location.latitude, location.longitude);
      if (requestId !== requestIdRef.current) return;
      setData(nextData);
      setError(null);
    } catch {
      if (requestId === requestIdRef.current) {
        setError("Data unavailable – showing the last successful update");
      }
    } finally {
      if (requestId === requestIdRef.current && showLoading) setLoading(false);
    }
  }, [todayKey, location]);

  useEffect(() => {
    try {
      localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(favorites));
    } catch {
      // Favorites remain usable for this session if browser storage is unavailable.
    }
  }, [favorites]);

  useEffect(() => {
    if (!navigator.geolocation) {
      setLocationStatus("Location access is unavailable in this browser");
      return;
    }

    const locationRequestId = ++locationSelectionRef.current;
    const requestCurrentLocation = () => navigator.geolocation!.getCurrentPosition(
      async (position) => {
        const latitude = position.coords.latitude;
        const longitude = position.coords.longitude;
        if (locationSelectionRef.current !== locationRequestId) return;
        setIsCurrentLocation(true);
        setLocation({ name: "Finding nearby town…", region: "", latitude, longitude });
        setLocationStatus("Using your current location");

        // Reverse-geocode the GPS coordinates to the nearest named populated place.
        try {
          const reverseUrl = new URL("https://nominatim.openstreetmap.org/reverse");
          reverseUrl.searchParams.set("format", "jsonv2");
          reverseUrl.searchParams.set("lat", String(latitude));
          reverseUrl.searchParams.set("lon", String(longitude));
          // Use a street/locality-level reverse lookup so Nominatim is less
          // likely to return only a county or broad administrative district.
          reverseUrl.searchParams.set("zoom", "14");
          reverseUrl.searchParams.set("addressdetails", "1");
          const response = await fetch(reverseUrl.toString(), {
            headers: { Accept: "application/json" },
          });
          if (!response.ok) throw new Error("Reverse geocoding failed");
          const result = await response.json();
          const address = result.address ?? {};
          // Prefer an actual populated place. Do not fall back to county,
          // state, road, or the reverse-geocoder's arbitrary object name.
          const townName =
            address.city ||
            address.town ||
            address.village ||
            address.hamlet ||
            address.municipality ||
            address.suburb ||
            address.locality ||
            address.neighbourhood;
          if (locationSelectionRef.current === locationRequestId) {
            setLocation((current) => ({
              ...current,
              name: townName || "Nearby",
              region: address["ISO3166-2-lvl4"]?.split("-").slice(-1)[0] || address.state || "",
            }));
          }
        } catch {
          if (locationSelectionRef.current === locationRequestId) {
            setLocation((current) => ({ ...current, name: "Nearby" }));
          }
        }
      },
      () => {
        if (locationSelectionRef.current === locationRequestId) {
          setLocationStatus("Location permission not granted · choose a place below");
        }
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );

    const resolveLocationPermission = async () => {
      // The browser's permission state is authoritative. Do not use a local
      // "prompted" flag: it can suppress the first real request after a reload.
      if (!navigator.permissions?.query) {
        requestCurrentLocation();
        return;
      }
      try {
        const permission = await navigator.permissions.query({ name: "geolocation" });
        if (locationSelectionRef.current !== locationRequestId) return;
        if (permission.state === "granted" || permission.state === "prompt") {
          requestCurrentLocation();
        } else {
          setLocationStatus("Location permission not granted · choose a place below");
        }
      } catch {
        // Some browsers do not implement the Permissions API consistently.
        requestCurrentLocation();
      }
    };

    void resolveLocationPermission();
  }, []);

  useEffect(() => {
    const query = searchText.trim();
    if (!query) {
      setSearchResults([]);
      setSearchError(null);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setSearching(true);
      setSearchError(null);
      try {
        const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
        url.searchParams.set("name", query);
        url.searchParams.set("count", "10");
        url.searchParams.set("language", "en");
        url.searchParams.set("format", "json");
        url.searchParams.set("countryCode", "US");
        const response = await fetch(url.toString(), { signal: controller.signal });
        if (!response.ok) throw new Error("Location search failed");
        const json = await response.json();
        const results: LocationChoice[] = (json.results ?? [])
          .filter((item: GeocodingResult) => item.country_code === "US")
          .map((item: GeocodingResult) => ({
            name: item.name,
            region: item.admin1 ?? "United States",
            latitude: item.latitude,
            longitude: item.longitude,
          }));
        setSearchResults(results);
        setSearchError(results.length === 0 ? "No U.S. locations found. Try a city or ZIP code." : null);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        setSearchError("Could not search locations. Please try again.");
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 250);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [searchText]);

  const chooseLocation = (nextLocation: LocationChoice) => {
    locationSelectionRef.current += 1;
    setIsCurrentLocation(false);
    setLocation(nextLocation);
    setSearchResults([]);
    setSearchText("");
    setLocationStatus("Forecast location selected");
    setSelectedDayKey(getDateKey(new Date()));
  };

  const isFavorite = favorites.some((item) =>
    item.latitude === location.latitude && item.longitude === location.longitude
  );
  const toggleFavorite = () => {
    setFavorites((current) => isFavorite
      ? current.filter((item) => item.latitude !== location.latitude || item.longitude !== location.longitude)
      : [...current, location]);
  };

  useEffect(() => {
    const interval = setInterval(() => {
      const nextTodayKey = getDateKey(new Date());
      if (nextTodayKey === todayKey) return;
      setTodayKey(nextTodayKey);
      setSelectedDayKey((current) => current === todayKey ? nextTodayKey : current);
    }, 60 * 1000);
    return () => clearInterval(interval);
  }, [todayKey]);

  useEffect(() => {
    void load();
    const interval = setInterval(() => void load(false), 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <div className="min-h-screen w-full flex flex-col items-center px-4 py-10 mx-auto max-w-md md:max-w-4xl lg:max-w-5xl">

      {/* Header */}
      <div className="w-full mb-7 text-center">
        <div className="inline-flex flex-col items-center gap-1 rounded-2xl px-6 py-4"
          style={{ background: "rgba(8,18,38,0.72)", backdropFilter: "blur(10px)", border: "1px solid rgba(255,255,255,0.22)" }}>
          <div className="flex items-center gap-2.5 mb-0.5">
            <img
              src="/winter-watch-logo-transparent.png"
              alt=""
              width={40}
              height={40}
              className="object-contain"
              style={{ borderRadius: "10px", clipPath: "inset(0 round 10px)" }}
              aria-hidden="true"
            />
            <h1 className="text-2xl font-bold tracking-tight text-white">Winter Watch</h1>
          </div>
          <p className="text-sm" style={{ color: "#93c5fd" }}>
            {isCurrentLocation ? (location.region ? `${location.name}, ${location.region}` : location.name) : `${location.name} · ${location.region}`}
          </p>
          <p className="mt-1 text-[10px] text-slate-400">
            {isCurrentLocation ? "Using your location" : locationStatus}
          </p>
        </div>
      </div>

      {/* Location search and favorites */}
      <div className="w-full rounded-2xl border border-white/22 p-4 mb-5"
        style={{ background: "rgba(10,22,44,0.88)" }}>
        <div>
          <input
            type="search"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder="Search any U.S. city or ZIP code"
            aria-label="Search U.S. locations"
            aria-busy={searching}
            className="w-full min-w-0 rounded-lg border border-white/27 bg-white/[0.06] px-3 py-2 text-sm text-white placeholder:text-slate-400 outline-none focus:border-blue-300"
          />
          {searching && <p className="mt-1.5 text-[10px] text-slate-400">Searching…</p>}
        </div>
        {searchError && <p className="mt-2 text-xs text-amber-200">{searchError}</p>}
        {searchResults.length > 0 && (
          <div className="mt-2 space-y-1">
            {searchResults.map((result, index) => (
              <button key={`${result.name}-${result.region}-${index}`} type="button"
                onClick={() => chooseLocation(result)}
                className="w-full rounded-lg px-3 py-2 text-left text-sm text-white hover:bg-white/10">
                <span className="font-medium">{result.name}</span>
                <span className="ml-2 text-xs text-slate-400">{result.region}</span>
              </button>
            ))}
          </div>
        )}
        <div className="mt-3 flex items-center justify-between gap-2">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Favorites</p>
          <button type="button" onClick={toggleFavorite}
            className="text-xs font-semibold text-blue-200 hover:text-white">
            {isFavorite ? "★ Remove favorite" : "☆ Save location"}
          </button>
        </div>
        {favorites.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {favorites.map((favorite, index) => (
              <div key={`${favorite.latitude}-${favorite.longitude}-${index}`} className="flex items-center rounded-lg border border-white/22 bg-white/[0.05]">                <button type="button" onClick={() => chooseLocation(favorite)}
                  className="px-2.5 py-1.5 text-xs text-slate-100 hover:text-white">
                  ★ {favorite.name}, {favorite.region}
                </button>
                <button type="button" aria-label={`Remove ${favorite.name} from favorites`}
                  onClick={() => setFavorites((current) => current.filter((item) =>
                    item.latitude !== favorite.latitude || item.longitude !== favorite.longitude
                  ))}
                  className="px-2 py-1.5 text-xs text-slate-400 hover:text-red-300">×</button>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-xs text-slate-500">Save a location to quickly return to it later.</p>
        )}
      </div>

      {/* Current conditions: live observation and short-range precipitation */}
      {data && (
        <CurrentConditions conditions={data.currentConditions} precipitation={data.nextPrecipitation15Min} />
      )}

      {/* Stats card */}
      <div className="w-full rounded-2xl border border-border p-6 mb-5 shadow-lg"
        style={{ background: "rgba(10,22,44,0.88)", backdropFilter: "blur(8px)" }}>
        {error && !data ? (
          <div className="flex flex-col items-center gap-2 py-4 text-center">
            <AlertIcon />
            <p className="text-destructive text-sm font-medium">{error}</p>
          </div>
        ) : loading && !data ? (
          <div className="flex flex-col items-center gap-3 py-6">
            <Spinner />
            <p className="text-muted-foreground text-sm">Fetching snow data…</p>
          </div>
        ) : data ? (
          <div className="space-y-4">
            {error && (
              <p className="text-xs text-amber-200/80 text-center">{error}</p>
            )}

            <div className="space-y-3">
              <div>
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Day
                </p>
                <div className="overflow-x-auto pb-1 scrollbar-thin" role="group" aria-label="Choose forecast day">
                  <div className="flex min-w-max gap-1.5">
                    {dayOptions.map(({ key }) => {
                      const selected = selectedDayKey === key;
                      const current = key === todayKey;
                      const forecast = data.days.find((day) => day.key === key);
                      const date = dateFromKey(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={selected}
                          aria-label={`${date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}, high ${forecast?.high ?? "unavailable"} degrees, low ${forecast?.low ?? "unavailable"} degrees, precipitation chance ${Math.round(forecast?.precipProbability ?? 0)} percent`}
                          onClick={() => setSelectedDayKey(key)}
                          className={`flex w-[76px] shrink-0 flex-col items-center gap-1 rounded-lg border px-2 py-2.5 text-center transition-colors ${
                            current
                              ? "border-white/35 bg-slate-400/25 text-white"
                              : "border-white/15 bg-white/[0.025] text-muted-foreground hover:bg-white/[0.07] hover:text-white"
                          } ${selected && !current ? "ring-1 ring-blue-300/70" : ""} ${selected && current ? "ring-1 ring-white/60" : ""}`}
                        >
                          <span className="text-[11px] font-bold uppercase tracking-wide">
                            {date.toLocaleDateString(undefined, { weekday: "short" })}
                          </span>
                          <span className="text-[10px] leading-none opacity-75">{date.getDate()}</span>
                          <span className="my-1 text-[25px] leading-none" aria-hidden="true">
                            {forecast ? <WeatherIcon code={forecast.weatherCode} showRain={(forecast.precipProbability ?? 0) > 30} /> : "—"}
                          </span>
                          <span className="text-sm font-bold leading-none">
                            {forecast?.high != null ? `${forecast.high}°` : "—"}
                          </span>
                          <span className="text-xs leading-none opacity-75">
                            {forecast?.low != null ? `${forecast.low}°` : "—"}
                          </span>
                          <span className="mt-1 text-[11px] font-semibold leading-none">
                            {`${Math.round(forecast?.precipProbability ?? 0)}%`}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div>
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Precipitation type
                </p>
                <div className="grid grid-cols-5 gap-1.5" role="group" aria-label="Choose precipitation type">
                  {PRECIP_SELECTIONS.map(({ value, label }) => {
                    const selected = precipSelection === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setPrecipSelection(value)}
                        className={`rounded-lg border px-1 py-2 text-[10px] font-semibold transition-colors ${
                          selected
                            ? "border-blue-300/70 bg-blue-400/25 text-white"
                            : "border-white/22 bg-white/[0.04] text-muted-foreground hover:text-white"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {isTodaySelected && (
              <>
                <StatRow label={`${metricName} so far`} value={metrics.soFar} />
                <div className="h-px bg-border" />
                <StatRow label={`${metricName} to come`} value={metrics.stillToCome} />
                <div className="h-px bg-border" />
              </>
            )}

            <div className="flex items-baseline justify-between">
              <span className="text-muted-foreground text-sm font-medium">
                {isYesterdaySelected ? "Total" : "Total expected"}
              </span>
              <span className="text-3xl font-bold text-primary tabular-nums">
                {metrics.total === 0
                  ? "0"
                  : isYesterdaySelected || (isTodaySelected && metrics.stillToCome === 0) || metrics.totalLow === metrics.totalHigh
                    ? metrics.total.toFixed(1)
                    : `${metrics.totalLow}–${metrics.totalHigh}`}
                <span className="text-base font-normal text-muted-foreground ml-1">in</span>
              </span>
            </div>

            {selectedDay?.peakHour && (
              <div className="rounded-xl px-4 py-2.5 flex items-center justify-between"
                style={{ background: "rgba(30,58,95,0.55)" }}>
                <span className="text-xs text-muted-foreground">Peak snow time</span>
                <span className="text-xs font-semibold">{selectedDay.peakHour}</span>
              </div>
            )}

            {/* Selected-day hourly chart, with a totals-only fallback */}
            {selectedDay && selectedDay.points.length >= 2 ? (
              <div className="mt-1 mx-auto w-full max-w-4xl">
                <div className="flex items-center justify-between mb-2">
                  <p className="text-xs text-muted-foreground">Hour-by-hour</p>
                  <div className="inline-flex rounded-lg border border-white/22 bg-white/[0.04] p-0.5" role="group" aria-label="Graph display">
                    {(["precipitation", "intensity"] as const).map((mode) => (
                      <button key={mode} type="button" aria-pressed={chartMode === mode}
                        onClick={() => setChartMode(mode)}
                        className={`rounded-md px-2.5 py-1 text-[10px] font-semibold capitalize transition-colors ${
                          chartMode === mode ? "bg-blue-400/25 text-white" : "text-muted-foreground hover:text-white"
                        }`}>
                        {mode}
                      </button>
                    ))}
                  </div>
                  <div className="hidden sm:flex items-center gap-3">
                    {chartMode === "precipitation" && (
                      <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                        <span className="inline-block w-5 h-[3px] rounded-full" style={{ background: "linear-gradient(90deg, #3b82f6, #22d3ee, #2dd4bf, #facc15, #fb923c, #ef4444)", boxShadow: "0 0 0 1px rgba(7,20,38,0.9)" }} />
                        Temp
                      </span>
                    )}
                    <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                      <span className="inline-block w-4 h-[3px] rounded-full" style={{ background: "linear-gradient(90deg, #4ade80 0 25%, #c084fc 25% 50%, #60a5fa 50% 75%, #f472b6 75%)" }} />
                      Precip
                    </span>
                  </div>
                </div>

                <WeatherChart points={selectedDay?.points ?? []} mode={chartMode} dailyProbability={selectedDay?.precipProbability ?? 0} />

                <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                    {LEGEND_ITEMS.map(({ type, label }) => (
                      <div key={type} className="flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: PRECIP_COLORS[type] }} />
                        <span className="text-[10px] text-muted-foreground">{label}</span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[10px] whitespace-nowrap" style={{ color: "#cbd5e1" }}>
                    Updated {formatTime(data.lastUpdated)}
                  </p>
                </div>
              </div>
            ) : (
              <PrecipitationTotals day={selectedDay} />
            )}
          </div>
        ) : null}
      </div>

      {/* Check Again */}
      <button onClick={() => void load()} disabled={loading}
        className="w-full py-4 rounded-2xl font-bold text-base tracking-wide transition-all active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed hover:brightness-110 mb-4 shadow-md"
        style={{ background: "hsl(210 82% 58%)", color: "hsl(220 30% 7%)" }}>
        {loading ? (
          <span className="flex items-center justify-center gap-2"><Spinner small />Checking…</span>
        ) : "Check Again"}
      </button>

      <p className="w-full px-1 text-xs text-muted-foreground text-center">
        Updates automatically every 5 minutes
      </p>
    </div>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────
function CurrentConditions({
  conditions,
  precipitation,
}: {
  conditions: CurrentConditionsData | null;
  precipitation: PrecipitationQuarterHour[];
}) {
  const quarterHourPoints = precipitation.slice(0, 12).map((point, index) =>
    index === 0 && (conditions?.currentPrecipitationRate ?? 0) > 0
      ? { ...point, rateInchesPerHour: conditions!.currentPrecipitationRate }
      : point
  );
  // Keep the API's native 15-minute forecast values, but render a denser
  // 5-minute visual series so the chart has the fine vertical-bar look.
  const chartPrecipitation = quarterHourPoints.length > 0
    ? Array.from({ length: 36 }, (_, index) => {
        const position = index / 3;
        const leftIndex = Math.floor(position);
        const rightIndex = Math.min(leftIndex + 1, quarterHourPoints.length - 1);
        const fraction = position - leftIndex;
        const left = quarterHourPoints[leftIndex] ?? quarterHourPoints[quarterHourPoints.length - 1];
        const right = quarterHourPoints[rightIndex] ?? left;
        return {
          time: new Date(left.time.getTime() + (right.time.getTime() - left.time.getTime()) * fraction),
          rateInchesPerHour: left.rateInchesPerHour +
            (right.rateInchesPerHour - left.rateInchesPerHour) * fraction,
          type: fraction < 0.5 ? left.type : right.type,
        };
      })
    : [];
  const isPrecipitatingNow = (conditions?.currentPrecipitationRate ?? 0) > 0;
  const firstWetIndex = chartPrecipitation.findIndex((point) => point.rateInchesPerHour > 0);
  const firstDryAfterNow = chartPrecipitation.findIndex((point, index) =>
    index > 0 && point.rateInchesPerHour <= 0
  );
  const hasPrecipitationSoon = firstWetIndex >= 0;
  const precipitationType = chartPrecipitation.find((point) => point.rateInchesPerHour > 0)?.type ?? "rain";
  const precipitationName = precipitationType === "mixed" ? "Mixed precipitation"
    : precipitationType === "ice" ? "Freezing rain"
    : precipitationType === "snow" ? "Snow" : "Rain";
  const minutesUntilStart = firstWetIndex * 15;
  const minutesUntilEnd = firstDryAfterNow > 0 ? firstDryAfterNow * 15 : null;
  const outlookMessage = isPrecipitatingNow
    ? minutesUntilEnd != null
      ? `${precipitationName} ending in about ${minutesUntilEnd} min`
      : `${precipitationName} continuing`
    : `${precipitationName} starting in about ${minutesUntilStart} min`;
  const conditionLabel = conditions
    ? wmoConditionLabel(conditions.weatherCode, conditions.isDay)
    : "Conditions unavailable";

  return (
    <section aria-label="Current conditions"
      className="w-full rounded-2xl border border-white/22 p-4 mb-5 shadow-lg"
      style={{ background: "rgba(10,22,44,0.88)", backdropFilter: "blur(8px)" }}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Current conditions</p>
          {conditions ? (
            <>
              <p className="mt-1 text-4xl font-bold leading-none text-white tabular-nums">{Math.round(conditions.temperature)}°</p>
              <p className="mt-1 text-sm text-slate-300">Feels like {Math.round(conditions.feelsLike)}°</p>
            </>
          ) : <p className="mt-2 text-sm text-slate-300">Current conditions unavailable</p>}
        </div>
        {conditions && (
          <div className="flex flex-col items-center gap-1 text-center">
            <WeatherIcon code={conditions.weatherCode} />
            <p className="text-sm font-semibold text-white">{conditionLabel}</p>
          </div>
        )}
      </div>
      {conditions && (
        <div className="mt-3 border-t border-white/15 pt-3">
          <p className="text-sm font-medium text-slate-200">
            UV {conditions.uvIndex == null ? "—" : Math.round(conditions.uvIndex)}
            <span className="mx-1 text-slate-500">·</span>{uvRiskLabel(conditions.uvIndex)}
          </p>
        </div>
      )}
      {hasPrecipitationSoon && (
        <div className="mt-4 border-t border-white/15 pt-3">
          <p className="mb-1 text-sm font-semibold text-white">{outlookMessage}</p>
          <p className="mb-3 text-[10px] text-slate-400">Next 3 hours · 15-minute intervals</p>
          <div className="mx-auto w-[33vw] min-w-[260px] max-w-[360px]">
            <div className="flex h-[76px] w-full items-end justify-between gap-[3px] border-b border-white/25 pb-0.5" role="img"
              aria-label={`${precipitationName} forecast over the next three hours, displayed as five-minute bars`}>
              {chartPrecipitation.map((point, index) => {
                const active = point.rateInchesPerHour > 0;
                const height = Math.max(5, Math.min(100, point.rateInchesPerHour / 1.2 * 100));
                return (
                  <div key={point.time.getTime() + "-" + index}
                    className="flex h-full min-w-0 flex-1 items-end justify-center">
                    <div className="relative h-full w-full max-w-[6px] overflow-hidden rounded-t-[2px] bg-slate-400/30"
                      title={formatTime(point.time) + " · " + (active ? "Precipitation" : "No precipitation")}>
                      <div className="absolute inset-x-0 bottom-0 rounded-t-[2px] transition-[height] duration-500 ease-out"
                        style={{
                          height: (active ? height : 0) + "%",
                          minHeight: active ? "4px" : "0",
                          background: precipitationIntensityShade(point.type, point.rateInchesPerHour),
                        }} />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="mt-2 grid grid-cols-7 text-[10px] text-slate-400">
              <span className="text-left">Now</span>
              <span className="text-center">30 min</span>
              <span className="text-center">1 hr</span>
              <span className="text-center">1 hr 30</span>
              <span className="text-center">2 hr</span>
              <span className="text-center">2 hr 30</span>
              <span className="text-right">3 hr</span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function StatRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-muted-foreground text-sm font-medium">{label}</span>
      <span className="text-3xl font-bold tabular-nums">
        {value === 0 ? "0" : value.toFixed(1)}
        <span className="text-base font-normal text-muted-foreground ml-1">in</span>
      </span>
    </div>
  );
}

function PrecipitationTotals({ day }: { day: DayForecast | null }) {
  const categories = [
    { type: "snow", label: "Snow" },
    { type: "mixed", label: "Mixed Precipitation" },
    { type: "ice", label: "Ice" },
    { type: "rain", label: "Rain" },
  ] as const;

  return (
    <div className="mt-1 rounded-xl border border-white/22 bg-white/[0.03] p-3">
      <p className="mb-2 text-xs font-medium text-muted-foreground">
        Hourly graph unavailable · daily totals
      </p>
      {day && day.points.length > 0 ? (
        <div className="grid grid-cols-2 gap-x-4 gap-y-2">
          {categories.map(({ type, label }) => (
            <div key={type} className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="h-2 w-2 rounded-full" style={{ background: PRECIP_COLORS[type] }} />
                {label}
              </span>
              <span className="text-xs font-semibold tabular-nums">
                {day.totals[type].toFixed(1)} in
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">No daily totals are available for this date.</p>
      )}
    </div>
  );
}

function Spinner({ small }: { small?: boolean }) {
  return (
    <svg className={`animate-spin ${small ? "w-4 h-4" : "w-6 h-6 text-primary"}`} fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      className="text-destructive">
      <circle cx="12" cy="12" r="10" />
      <line vectorEffect="non-scaling-stroke" x1="12" x2="12" y1="8" y2="12" />
      <line vectorEffect="non-scaling-stroke" x1="12" x2="12.01" y1="16" y2="16" />
    </svg>
  );
}