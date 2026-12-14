// Weekly check-in for a group: a member taps "I'm here" once a week. The rules that need no database live here.
export class SelfCheckinHelper {
  // The membership gateway hands back the raw row, so the switch may be a boolean, a 0/1 number or a one-byte buffer.
  static isOn(value: unknown): boolean {
    if (value === true || value === 1 || value === "1") return true;
    return Buffer.isBuffer(value) && value.length > 0 && value[0] === 1;
  }

  // The member's own calendar day (YYYY-MM-DD), so an evening rehearsal is not filed under tomorrow.
  // Only a day next to the server's own date is taken; anything else falls back to the server's date.
  static day(requested: unknown, now: Date = new Date()): string {
    const today = now.toISOString().slice(0, 10);
    if (typeof requested !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(requested)) return today;
    const asked = Date.parse(requested + "T00:00:00Z");
    if (Number.isNaN(asked)) return today;
    const apart = Math.abs(asked - Date.parse(today + "T00:00:00Z")) / 86400000;
    return apart <= 1 ? requested : today;
  }

  // Sunday to Saturday around the given day.
  static week(day: string): { from: string; to: string } {
    const d = new Date(day + "T00:00:00Z");
    const from = new Date(d.getTime() - d.getUTCDay() * 86400000);
    const to = new Date(from.getTime() + 6 * 86400000);
    return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
  }
}
