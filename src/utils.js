// COPIED from docs/.vitepress/utils.js — keep in sync with the original in web-template.
const WEEKDAY_CODES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

// Keys produced by the `&index` append (see accessMultikey) end in "#<n>".
// Renderers call stripIndex() to get the text to show.
const INDEX_SUFFIX = /#\d+$/;
export const stripIndex = (key) => String(key ?? "").replace(INDEX_SUFFIX, "");

// Order keys by their text first, then by the number of their "#<n>" suffix (numerically,
// so #2 comes before #10).
const suffixNumber = (key) => Number(/#(\d+)$/.exec(key)?.[1] ?? 0);
const byKeyText = (a, b) => stripIndex(a).localeCompare(stripIndex(b)) || suffixNumber(a) - suffixNumber(b);

// A level without its `&` appends: "times&index" -> "times".
const withoutAppends = (field) =>
  String(field)
    .split("+")
    .map((group) => group.split("&")[0])
    .join("+");

// Position of a weekday key ("SA", "MO,TU,WE,TH,FR") in the week; -1 for any other key.
const weekdayRank = (key) => WEEKDAY_CODES.indexOf(stripIndex(key).split(",")[0]);

// What the last grouping level keeps of an event: `link` (when it has its own page), its
// `dates` and its `byweek` (weeks of the month it is limited to). Empty values are left out.
function stubOf(event) {
  const stub = {};
  if (event.link) stub.link = event.link;
  const dates = toArray(event.dates);
  if (dates.length) stub.dates = dates;
  const weeks = toArray(event.byweek);
  if (weeks.length) stub.byweek = weeks;
  return stub;
}

export function groupEvents(events, fields = []) {
  if (fields.length === 0) return events;
  const field = fields[0];
  const base = withoutAppends(field);
  const grouped = events.reduce((acc, event, i) => {
    const key_array = accessMultikey(event, field, i);
    for (const key of key_array) {
      if (!acc[key]) acc[key] = [];
      if (fields.length > 1 || base == "all") acc[key].push(event);
      // Last level: keep only a small stub per event (see stubOf), so renderers (Calendar.vue)
      // can link the line and tell when it happens without duplicating whole events.
      else acc[key].push(stubOf(event));
    }
    return acc;
  }, {});

  const keys = Object.keys(grouped);
  if (base == "times") {
    keys.sort(byKeyText);
  } else if (keys.some((key) => weekdayRank(key) >= 0)) {
    // Weekday keys (recurring events) go first, in week order. Any other key
    // (e.g. ISO dates, already chronological) keeps its relative order after them.
    const rank = (key) => (weekdayRank(key) >= 0 ? weekdayRank(key) : WEEKDAY_CODES.length);
    keys.sort((a, b) => rank(a) - rank(b));
  }

  return keys.reduce((acc, key) => {
    acc[key] = groupEvents(grouped[key], fields.slice(1));
    return acc;
  }, {});
}

// Syntax of one level (see accessMultikey), loosest to tightest:
//   a+b    one key per value of a and of b: the event shows up under each of them
//   a&b    append: the keys of a, each followed by the value(s) of b. Nothing is multiplied
//          (several values of b are joined with ", "). `&index` appends "#<n>" instead, the
//          event's position in the group being split, so events that share all their data
//          stay apart. Calendar.vue hides that suffix (stripIndex).
//   a/b    fallback: b only when a has no value
//   a-b    the values of a, minus those of b
//
// Default `ordering` for calendar sections, meant to fit most event data. Each
// entry is one level of the nested tables Calendar.vue renders:
//   eventTypeTitle   one table per event type (the event's title when it has no type)
//   byday/dates      rows: weekday for recurring events, else each date
//   skip             no column level (a single headerless column)
//   times&index      lines: the time of day (`&index` keeps events that share it from merging)
//   title-eventTypeTitle+byweek+locations+notes
//                    extra info: the title (only when it adds something to the
//                    type title), week of the month, place and notes
export const DEFAULT_ORDERING = ["eventTypeTitle", "byday/dates", "skip", "times&index", "title-eventTypeTitle+byweek+locations+notes"];

// Ordering for sections that list only masses: one table per weekday group
// (Mon-Fri / Sat / Sun), then the times, then the places, with the week of the
// month and the notes as extra info ("Laborable/Festivo > Horas > Lugares > Notas").
export const MASS_ORDERING = ["weekday", "times", "skip", "locations", "byday-weekday+byweek+notes"];

// Filter terms that keep only masses: the bare word (the editor's "Solo misas"
// option) or the `type` of the mass event type (lowercased, like the filter).
const MASS_TERMS = new Set(["mass", '"type":"mass"']);

// True when the filter keeps only masses: every alternative (`|`) has a positive
// mass term (so "mass" and "mass&!byday:empty" do, "!mass" and "funeral" do not).
// Same syntax as applyComplexFilter.
export function isMassFilter(filter) {
  if (typeof filter !== "string" || !filter.trim()) return false;
  return filter
    .toLowerCase()
    .split("|")
    .every((orPart) => orPart.split("&").some((term) => MASS_TERMS.has(term.trim())));
}

// Levels of a calendar section's tables. First match wins:
//   1. `ordering`: a 5-level string saved by the editor (legacy data: the editor
//      no longer lets the user edit it, but sites may still have one)
//   2. `order`: the older array form
//   3. nothing saved: chosen from the section's `filter` (masses only -> MASS_ORDERING)
//   4. DEFAULT_ORDERING
// Always returns a new array, so callers can't mutate the defaults.
export function assembleOrder(section) {
  const custom = section?.ordering?.split(",").map((field) => field.trim());
  if (custom && custom.length == 5) return custom;

  // Backward compatibility: legacy `order` array
  if (Array.isArray(section?.order) && section.order.length) {
    return section.order;
  }

  if (isMassFilter(section?.filter)) return [...MASS_ORDERING];

  // Default fallback
  return [...DEFAULT_ORDERING];
}

export function toArray(value) {
  if (Array.isArray(value)) {
    if (value.length) return value;
    return [];
  }
  if (typeof value === "string") return [value];
  return [];
}

// The values of one field of the event (`weekday` and `byday` are derived from `byday`).
function fieldValues(obj, key) {
  if (key == "weekday") return weekday(obj.byday);
  if (key == "byday") return formatWeekdays(obj.byday);
  return toArray(obj[key]);
}

// One `/` fallback chain with its `-` subtractions: the values of the first fallback that
// has any, minus the values (or the literal text) of each subtracted key.
function resolveGroup(obj, group) {
  for (const fallback of group.split("/")) {
    const [mainKey, ...keysToSubtract] = fallback.split("-");
    let value = fieldValues(obj, mainKey);

    if (value.length > 0) {
      // If there are subtraction keys, filter the current values
      for (const subKey of keysToSubtract) {
        let subtractValues = fieldValues(obj, subKey);
        if (!subtractValues.length) subtractValues = [subKey];
        value = value.filter((val) => !subtractValues.includes(val));
      }
      return value; // Found a valid fallback, stop looking in this group
    }
  }
  return [];
}

// Keys of one level of an event. Precedence, loosest to tightest: `+`, `&`, `/`, `-`.
//   a+b   additive: the keys of a and the keys of b (the event lands in each)
//   a&b   append: every key of a followed by b. `&index` appends "#<index + 1>" (`index` is the
//         0-based position of the event in the list being grouped); any other b appends its
//         values joined with ", " after a space. An empty b appends nothing.
export function accessMultikey(obj, multikey, index = 0) {
  let result = [];

  // 1. Split by '+' to get additive groups
  for (const group of multikey.split("+")) {
    // 2. Split by '&': the first part gives the keys, the others are appended to each of them
    const [head, ...appends] = group.split("&");
    let keys = resolveGroup(obj, head);

    if (appends.length) {
      if (!keys.length) keys = [""];
      for (const part of appends) {
        if (part === "index") {
          keys = keys.map((key) => `${key}#${index + 1}`);
        } else {
          const text = resolveGroup(obj, part).join(", ");
          keys = keys.map((key) => (key && text ? `${key} ${text}` : key || text));
        }
      }
      keys = keys.filter(Boolean);
    }

    result = result.concat(keys);
  }
  return result.length ? result.filter(Boolean) : [""];
}

// The text a plain filter term is searched in: the event as lowercased JSON, so
// structured terms keep working (`"type":"mass"`, `byday:empty`, `!dates:empty`).
//
// Fields that only describe *other things* are left out, because a bare term such as
// a place name (`ituren`) is a substring search and would otherwise hit them:
//   place   the WHOLE place object (name, address, geo and every image URL).
//           The event's `locations` already carries the place name. Without this an
//           event in Zubieta matched "ituren" through the photo
//           ".../Zubietako_joaldunak_iturendarren_bila.jpg" of the Zubieta place.
//   link    URL slug of the event's own page (derived from its title)
//   id      the editor's internal id: an opaque string a bare term could match by accident
//   images / image
//           image URLs. Only whether there are any is kept, so `images:empty` and
//           `!images:empty` still work.
export function searchableText(obj) {
  const json = JSON.stringify(obj, (key, value) => {
    if (key === "place" || key === "link" || key === "id") return undefined;
    if (key === "images" || key === "image") {
      if (Array.isArray(value)) return value.length ? ["…"] : value;
      return value ? "…" : value;
    }
    return value;
  });
  return (json ?? "").toLowerCase().replaceAll('":[]', ":empty");
}

// Case/accent-insensitive form used to compare place names.
const fold = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

// True when `name` appears as a whole word in one of the event's locations
// (`locations`, else the place name). "ituren" matches "Ituren" and "Ituren (Iglesia)"
// but not "Iturendarren"; "lesaka" matches "Residencia Andra Mari (Lesaka)".
export function matchesLocation(obj, name) {
  const wanted = fold(name);
  if (!wanted) return false;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u");
  const names = [...toArray(obj?.locations), obj?.place?.name].filter(Boolean).map(fold);
  return names.some((n) => re.test(n));
}

// Filter syntax: terms joined by `&` (AND), groups joined by `|` (OR), `!` negates a term.
//   plain term        substring of the event's searchableText()
//   location:<name>   exact: <name> is a whole word of one of the event's locations
//                     (what a page for one place should use, e.g. "location:{{name}}")
export function applyComplexFilter(obj, filter) {
  if (!filter) return true;

  const content = searchableText(obj);

  // 1. Split by OR (|) - Any one of these groups must be true
  const orParts = filter.toLowerCase().split("|");

  return orParts.some((orPart) => {
    // 2. Split by AND (&) - All of these terms must be true
    const andTerms = orPart.split("&");

    return andTerms.every((term) => {
      let searchTerm = term.trim();
      let isNegated = false;

      // 3. Handle the negation (!) at the start of any term
      if (searchTerm.startsWith("!")) {
        isNegated = true;
        searchTerm = searchTerm.slice(1).trim();
      }

      const found = searchTerm.startsWith("location:") ? matchesLocation(obj, searchTerm.slice("location:".length)) : content.includes(searchTerm);

      // If negated, we want NOT found. Otherwise, we want found.
      return isNegated ? !found : found;
    });
  });
}

export function formatWeekdays(days) {
  // 1. Define the reference order
  const order = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

  // 2. Sort the array based on the reference order
  const sortedDays = [...days].sort((a, b) => order.indexOf(a) - order.indexOf(b));

  // 3. Check for the "mo" through "fr" sequence
  const workDays = ["MO", "TU", "WE", "TH", "FR"];
  const hasAllWorkDays = workDays.every((day) => sortedDays.includes(day));

  if (hasAllWorkDays) {
    // Remove mo, tu, we, th, fr and replace with the string
    const others = sortedDays.filter((day) => !workDays.includes(day));
    return ["MO,TU,WE,TH,FR", ...others];
  }

  return sortedDays;
}

function weekday(days) {
  const w = [];
  if (days.join(",").match(/mo|tu|we|th|fr/i)) w.push("MO,TU,WE,TH,FR");
  if (days.join(",").toLowerCase().includes("sa")) w.push("SA");
  if (days.join(",").toLowerCase().includes("su")) w.push("SU");
  return w;
}

// Singular weekday names (index 0 = Sunday, like Date#getDay) for printing a
// date. Not the same as the recurring-event forms in tr() ("Sábados",
// "Astelehenetan"...), which read wrong in front of a date.
const WEEKDAY_NAMES = {
  eu: ["Igandea", "Astelehena", "Asteartea", "Asteazkena", "Osteguna", "Ostirala", "Larunbata"],
  es: ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"],
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  bg: ["Неделя", "Понеделник", "Вторник", "Сряда", "Четвъртък", "Петък", "Събота"],
  it: ["Domenica", "Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato"],
  ro: ["Duminică", "Luni", "Marți", "Miercuri", "Joi", "Vineri", "Sâmbătă"],
  pt: ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"],
  ca: ["Diumenge", "Dilluns", "Dimarts", "Dimecres", "Dijous", "Divendres", "Dissabte"],
  ar: ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"],
  de: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
  fr: ["Dimanche", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi"],
};

// Languages whose month names are lowercase in running text. formatDate keeps
// the capital for the plain date; with the weekday they are lowercased
// ("Martes 20 octubre"). English and German keep the capital.
const LOWERCASE_MONTH_LANGS = new Set(["eu", "es", "bg", "it", "ro", "pt", "ca", "fr"]);

// `options.weekday`: also print the weekday before the date, in the language's
// own order:  es "Martes 20 octubre", en "Tuesday 20 October",
//             eu "Asteartea, urriak 20".
// Languages without a weekday table get the plain date.
export function formatDate(isoString, lang = "Español:es", { weekday = false } = {}) {
  if (typeof isoString !== "string") return "";
  if (typeof lang !== "string") return isoString;
  const langCode = lang.split(":")[1];
  const date = new Date(isoString.split("/")?.toReversed()?.join("-"));
  if (isNaN(date.getTime())) return tr(isoString, lang);
  const monthIndex = date.getMonth();
  const now = new Date();
  const note = date.getFullYear() < now.getFullYear() ? `(${date.getFullYear()})` : "";

  const months = {
    eu: ["Urtarrilak", "Otsailak", "Martxoak", "Apirilak", "Maiatzak", "Ekainak", "Uztailak", "Abuztuak", "Irailak", "Urriak", "Azaroak", "Abenduak"],
    es: ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"],
    en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
    bg: ["Януари", "Февруари", "Март", "Април", "Май", "Юни", "Юли", "Август", "Септември", "Октомври", "Ноември", "Декември"],
    it: ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"],
    ro: ["Ianuarie", "Februarie", "Martie", "Aprilie", "Mai", "Iunie", "Iulie", "August", "Septembrie", "Octombrie", "Noiembrie", "Decembrie"],
    pt: ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"],
    ca: ["Gener", "Febrer", "Març", "Abril", "Maig", "Juny", "Juliol", "Agost", "Setembre", "Octubre", "Novembre", "Desembre"],
    ar: ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"],
    de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
    fr: ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"],
    default: ["-I", "-II", "-III", "-IV", "-V", "-VI", "-VII", "-VIII", "-IX", "-X", "-XI", "-XII"],
  };

  const names = months[langCode] || months["default"];
  const formatted = langCode === "eu" ? `${names[monthIndex]} ${date.getDate()} ${note}`.trim() : `${date.getDate()} ${names[monthIndex]} ${note}`.trim();

  const dayNames = weekday && WEEKDAY_NAMES[langCode];
  if (!dayNames) return formatted;
  const rest = LOWERCASE_MONTH_LANGS.has(langCode) ? formatted.toLowerCase() : formatted;
  // The weekday is read from the same parsed date as the day of the month, so both always agree.
  return langCode === "eu" ? `${dayNames[date.getDay()]}, ${rest}` : `${dayNames[date.getDay()]} ${rest}`;
}

function tr(str, lang = "Español:es") {
  if (!str) return "";
  const langCode = lang.split(":")[1];
  const map = {
    eu: {
      mo: "Astelehenetan",
      tu: "Asteartetan",
      we: "Asteazkenetan",
      th: "Ostegunetan",
      fr: "Ostiraletan",
      sa: "Larunbatetan",
      su: "Igandetan",
      "mo,tu,we,th,fr": "Astelehenetik ostiralera",
      yearly: "Urtero",
      monthly: "Hilero",
      biweekly: "Bi astetik behin",
      week1: "1. astea",
      week2: "2. astea",
      week3: "3. astea",
      week4: "4. astea",
      week5: "5. astea",
    },
    es: {
      mo: "Lunes",
      tu: "Martes",
      we: "Miércoles",
      th: "Jueves",
      fr: "Viernes",
      sa: "Sábados",
      su: "Domingos",
      "mo,tu,we,th,fr": "Lunes a viernes",
      yearly: "Anualmente",
      monthly: "Mensualmente",
      biweekly: "Cada dos semanas",
      week1: "1ª semana",
      week2: "2ª semana",
      week3: "3ª semana",
      week4: "4ª semana",
      week5: "5ª semana",
    },
    ca: {
      mo: "Dilluns",
      tu: "Dimarts",
      we: "Dimecres",
      th: "Dijous",
      fr: "Divendres",
      sa: "Dissabte",
      su: "Diumenge",
      "mo,tu,we,th,fr": "De dilluns a divendres",
      yearly: "Anualment",
      monthly: "Mensualment",
      biweekly: "Cada dues setmanes",
      week1: "1a setmana",
      week2: "2a setmana",
      week3: "3a setmana",
      week4: "4a setmana",
      week5: "5a setmana",
    },
    en: {
      mo: "Monday",
      tu: "Tuesday",
      we: "Wednesday",
      th: "Thursday",
      fr: "Friday",
      sa: "Saturday",
      su: "Sunday",
      "mo,tu,we,th,fr": "Monday to Friday",
      yearly: "Yearly",
      monthly: "Monthly",
      biweekly: "Biweekly",
      week1: "1st week",
      week2: "2nd week",
      week3: "3rd week",
      week4: "4th week",
      week5: "5th week",
    },
    fr: {
      mo: "Lundi",
      tu: "Mardi",
      we: "Mercredi",
      th: "Jeudi",
      fr: "Vendredi",
      sa: "Samedi",
      su: "Dimanche",
      "mo,tu,we,th,fr": "Du lundi au vendredi",
      yearly: "Annuellement",
      monthly: "Mensuellement",
      biweekly: "Toutes les deux semaines",
      week1: "1re semaine",
      week2: "2e semaine",
      week3: "3e semaine",
      week4: "4e semaine",
      week5: "5e semaine",
    },
    de: {
      mo: "Montag",
      tu: "Dienstag",
      we: "Mittwoch",
      th: "Donnerstag",
      fr: "Freitag",
      sa: "Samstag",
      su: "Sonntag",
      "mo,tu,we,th,fr": "Montag bis Freitag",
      yearly: "Jährlich",
      monthly: "Monatlich",
      biweekly: "Alle zwei Wochen",
      week1: "1. Woche",
      week2: "2. Woche",
      week3: "3. Woche",
      week4: "4. Woche",
      week5: "5. Woche",
    },
    it: {
      mo: "Lunedì",
      tu: "Martedì",
      we: "Mercoledì",
      th: "Giovedì",
      fr: "Venerdì",
      sa: "Sabato",
      su: "Domenica",
      "mo,tu,we,th,fr": "Da lunedì a venerdì",
      yearly: "Annualmente",
      monthly: "Mensilmente",
      biweekly: "Ogni due settimane",
      week1: "1ª settimanae",
      week2: "2ª settimanae",
      week3: "3ª settimanae",
      week4: "4ª settimanae",
      week5: "5ª settimanae",
    },
    pt: {
      mo: "Segunda-feira",
      tu: "Terça-feira",
      we: "Quarta-feira",
      th: "Quinta-feira",
      fr: "Sexta-feira",
      sa: "Sábado",
      su: "Domingo",
      "mo,tu,we,th,fr": "De segunda a sexta-feira",
      yearly: "Anualmente",
      monthly: "Mensalmente",
      biweekly: "A cada duas semanas",
      week1: "1ª semana",
      week2: "2ª semana",
      week3: "3ª semana",
      week4: "4ª semana",
      week5: "5ª semana",
    },
    ro: {
      mo: "Luni",
      tu: "Marți",
      we: "Miercuri",
      th: "Joi",
      fr: "Vineri",
      sa: "Sâmbătă",
      su: "Duminică",
      "mo,tu,we,th,fr": "De luni până vineri",
      yearly: "Anual",
      monthly: "Lunar",
      biweekly: "La fiecare două săptămâni",
      week1: "Prima săptămână",
      week2: "A doua săptămână",
      week3: "A treia săptămână",
      week4: "A patra săptămână",
      week5: "A cincea săptămână",
    },
    ar: {
      mo: "الاثنين",
      tu: "الثلاثاء",
      we: "الأربعاء",
      th: "الخميس",
      fr: "الجمعة",
      sa: "السبت",
      su: "الأحد",
      "mo,tu,we,th,fr": "من الاثنين إلى الجمعة",
      yearly: "سنوياً",
      monthly: "شهرياً",
      biweekly: "كل أسبوعين",
      week1: "الأسبوع الأول من الشهر",
      week2: "الأسبوع الثاني من الشهر",
      week3: "الأسبوع الثالث من الشهر",
      week4: "الأسبوع الرابع من الشهر",
      week5: "الأسبوع الخامس من الشهر",
    },
    bg: {
      mo: "Понеделник",
      tu: "Вторник",
      we: "Сряда",
      th: "Четвъртък",
      fr: "Петък",
      sa: "Събота",
      su: "Неделя",
      "mo,tu,we,th,fr": "От понеделник до петък",
      yearly: "Годишно",
      monthly: "Месечно",
      biweekly: "На всеки две седмици",
      week1: "Първа седмица",
      week2: "Втора седмица",
      week3: "Трета седмица",
      week4: "Четвърта седмица",
      week5: "Пета седмица",
    },
  };
  return map[langCode]?.[str.toLowerCase()] || str;
}

export function slugify(str) {
  if (!str) return "";

  if (Array.isArray(str)) str = str[0]
  const slug = str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug || `${hash(str)}`;
}

function hash(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

// Tag groups understood by grid() / Grid.vue. Inside one group only one tag is meant
// to be active, so a *default* from a group must never be added when the user (or the
// editor) already picked a tag of that group.
export const TAG_GROUPS = {
  layout: ["carousel", "3d", "masonry", "horizontal", "vertical"],
  size: ["xs", "tiny", "small", "medium", "large", "xl", "wide"],
};

// Returns `tags` plus every default the user has not already overridden.
// Pure: never mutates its input.
export function defaultTags(tags, defaults = []) {
  const current = Array.isArray(tags) ? tags : [];
  const extra = defaults.filter((tag) => {
    if (current.includes(tag)) return false;
    const group = Object.values(TAG_GROUPS).find((g) => g.includes(tag));
    return !group || !group.some((t) => current.includes(t));
  });
  return [...current, ...extra];
}

// Same, for a whole block: `<Grid :block="withDefaultTags(block, ['small'])">`.
export function withDefaultTags(block, defaults = []) {
  return { ...block, tags: defaultTags(block?.tags, defaults) };
}

export function grid(section) {
  let { tags = [], elements = [] } = section;

  // 1. Layout Base
  const base = "container mx-auto";
  const directions = {
    horizontal: "flex flex-nowrap overflow-x-scroll *:flex-shrink-0 hidescrollbar pr-8",
    masonry: "columns-2 md:columns-3 lg:columns-4 gap-0 *:!w-1/1",
    vertical: "flex flex-wrap justify-center text-center",
  };
  const sizes = {
    xs: "py-2 *:w-1/2 *:sm:w-1/3 *:md:w-1/6 *:p-1",
    tiny: "py-4 *:w-1/3 *:sm:w-1/4 *:md:w-1/5 *:p-1",
    small: "py-4 *:w-1/2 *:md:w-1/3 *:lg:w-1/4 *:p-2",
    medium: "py-4 *:w-full *:sm:w-1/2 *:md:w-1/3 *:p-2 px-2",
    large: "py-4 *:w-full *:sm:w-2/3 *:p-2",
    xl: "py-4 *:w-full *:md:w-5/6 *:p-2",
    // 1 column, 2 from md, 3 from lg: for wide cards (image + text side by side)
    wide: "py-4 *:w-full *:md:w-1/2 *:lg:w-1/3 *:p-2 px-2",
  };

  // 2. Find the active size and direction
  const defaultSize = elements.length == 1 ? "large" : "medium";
  const activeSize = Object.keys(sizes).find((s) => tags.includes(s)) || defaultSize;
  const activeDirection = Object.keys(directions).find((s) => tags.includes(s)) || "vertical";

  // 3. Visual modifiers (applied via Tailwind star-variants to child elements)
  const modifiers = [];
  if (tags.includes("dense")) modifiers.push("*:!p-1");
  if (tags.includes("spacious")) modifiers.push("*:!p-4");
  if (tags.includes("cards")) modifiers.push("[&>*>*]:!shadow-xl", "[&>*>*]:!rounded-xl", "[&>*>*]:!bg-white", "[&>*>*]:overflow-hidden");
  if (tags.includes("bordered")) modifiers.push("[&>*>*]:!border-2", "[&>*>*]:!border-accent", "[&>*>*]:!rounded-xl");
  if (tags.includes("flat")) modifiers.push("[&>*>*]:!hadow-none");

  return `${base} ${directions[activeDirection]} ${sizes[activeSize]} ${modifiers.join(" ")}`;

}

// Determine the CSS classes for a section based on its tags.
// Extracted from Layout.vue to be unit-testable.
export function getSectionClasses(tags = []) {
  const classes = [];

  if (tags.includes("dark")) {
    classes.push("[&_*]:text-white", "bg-[#222831]", "pt-4");
  }

  if (tags.includes("fullbleed")) {
    classes.push("w-full", "px-0");
  } else if (tags.includes("twocols")) {
    classes.push("w-full", "md:w-1/2", "flex-none", "align-top", "px-2", "mx-auto");
  } else {
    classes.push("block", "w-full");
  }

  if (tags.includes("narrow")) {
    classes.push("max-w-3xl", "mx-auto");
  }

  return classes;
}

export async function getAddress(lat, lng, name, zoom = 17) {
  if (!lat || !lng) return {};
  let extra = {
    google: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`,
    osm: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=${zoom}/${lat}/${lng}`,
  };

  // IMPORTANT: Nominatim requires a custom User-Agent AND a Referer to identify
  // your app (see https://operations.osmfoundation.org/policies/nominatim/).
  // Without a Referer the public instance rejects the request and returns an
  // XML error page (not JSON), which breaks response.json() below.
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`;

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "ParroquiaApp-Project-Manager (email@parroquia.app)",
        "Accept": "application/json",
        "Referer": "https://parroquia.app/",
      },
    });

    // Nominatim may return a non-OK response (429, 403, etc.)
    // with an XML/HTML error body instead of JSON. Bail out early with just the
    // map links.
    if (!response.ok) {
      console.error(`Lookup failed: Nominatim returned HTTP ${response.status}`);
      return extra;
    }

    // Verify the response is actually JSON before parsing. A CDN/proxy or
    // Nominatim error page can come back as text/xml or text/html even with
    // format=jsonv2 requested.
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      console.error(`Lookup failed: expected JSON but got ${contentType || "unknown content-type"}`);
      return extra;
    }

    const data = await response.json();

    // Nominatim returns { "error": "..." } for points it can't reverse-geocode
    // (e.g. ocean coordinates).
    if (data.error) {
      console.error(`Lookup failed: ${data.error}`);
      return extra;
    }

    // Consolidated address field only (idea: address)
    const parts = [
      data.address?.road || data.address?.pedestrian,
      data.address?.hamlet || data.address?.village || data.address?.town || data.address?.city,
      data.address?.postcode,
      data.address?.state,
      data.address?.country,
    ].filter(Boolean);
    const addressStr = data.display_name || parts.join(", ");
    return {
      ...extra,
      address: addressStr,
    };
  } catch (error) {
    console.error("Lookup failed:", error);
    return extra;
  }
}


// Language codes are authored "Label:code" (e.g. "Español:es"); the bit after
// ":" is the URL code, else fall back to the first two lowercase letters.
export function getCode(lang) {
  return lang.split(":")[1] || lang.slice(0, 2).toLowerCase();
}


// The old editable "Plantilla ..." pages. Page content is generated now (generatedPages.js);
// sites may still carry them, so they are never emitted.
export const isTemplatePage = (p) => /^Plantilla (templos|pueblos|eventos)$/.test(p?.protected ?? "");

// True when the site's nav style already shows the page's events in the header.
export const hasHeaderEvents = (theme) => theme?.navStyle == "47herri" || (Array.isArray(theme?.navStyle) && theme.navStyle.includes("showEvents"));

export function oklchToHex(l, c, h) {
  // Convert OKLCH to OKLAB
  const hRad = (h * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

  // OKLAB to Linear LMS
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;

  // Linear LMS to Linear sRGB
  let r = +4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S;
  let g = -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S;
  let bl = -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S;

  // Linear sRGB to Gamma-encoded sRGB
  const gamma = (v) =>
    v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055;

  // Clamp to [0, 255]
  const toByte = (v) =>
    Math.min(255, Math.max(0, Math.round(gamma(v) * 255)));

  return `#${[toByte(r), toByte(g), toByte(bl)]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")}`;
}
