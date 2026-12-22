// Weekly check-in for a group: a member taps "I'm here" once a week. The rules that need no database live here.
export class SelfCheckinHelper {
  // The membership gateway hands back the raw row, so the switch may be a boolean, a 0/1 number or a one-byte buffer.
  static isOn(value: unknown): boolean {
    if (value === true || value === 1 || value === "1") return true;
    return Buffer.isBuffer(value) && value.length > 0 && value[0] === 1;
  }

  // Sunday to Saturday around the given day.
  static week(day: string): { from: string; to: string } {
    const d = new Date(day + "T00:00:00Z");
    const from = new Date(d.getTime() - d.getUTCDay() * 86400000);
    const to = new Date(from.getTime() + 6 * 86400000);
    return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
  }
}
