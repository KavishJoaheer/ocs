const VALID_COLLECTION_WEEKDAYS = [1, 3, 5, 6]; // Mon, Wed, Fri, Sat
const COLLECTION_WINDOW_DAYS_AHEAD = 21;
const DEFAULT_VALID_DAY_COUNT = 4;

const collectionLabel = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  weekday: "short",
  day: "numeric",
  month: "short",
});

export function getValidCollectionDays(count = DEFAULT_VALID_DAY_COUNT) {
  const dates = [];
  const checkDate = new Date(Date.now() + 4 * 60 * 60 * 1000);
  let safetyCounter = 0;
  while (dates.length < count && safetyCounter < COLLECTION_WINDOW_DAYS_AHEAD) {
    checkDate.setUTCDate(checkDate.getUTCDate() + 1);
    safetyCounter += 1;
    if (VALID_COLLECTION_WEEKDAYS.includes(checkDate.getUTCDay())) {
      dates.push({
        formatted: collectionLabel.format(checkDate),
        iso: checkDate.toISOString().slice(0, 10),
        weekday: checkDate.getUTCDay(),
      });
    }
  }
  return dates;
}

export function isValidCollectionWeekday(weekday) {
  return VALID_COLLECTION_WEEKDAYS.includes(Number(weekday));
}

export function describeCollectionWeekday(weekday) {
  const names = {
    1: "Monday",
    3: "Wednesday",
    5: "Friday",
    6: "Saturday",
  };
  return names[Number(weekday)] || "";
}

export { VALID_COLLECTION_WEEKDAYS };
