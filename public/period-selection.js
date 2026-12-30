function mondayFor(date) {
  const monday = new Date(`${date}T00:00:00.000Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

export function periodForView(view, previous, remembered, today) {
  if (remembered) return remembered;
  const anchor = previous ? (previous.length === 7 ? `${previous}-01` : previous) : today;
  if (view === "monthly") return anchor.slice(0, 7);
  return mondayFor(previous?.length === 7 && previous === today.slice(0, 7) ? today : anchor);
}
