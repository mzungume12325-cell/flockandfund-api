// A toll-free number held for a church on our own Telnyx account (flock-and-fund).
// status: starting (being set up) | waiting (with the carriers) | ready | needs_fix (carriers asked for a correction)
export class TextingNumber {
  public id?: string;
  public churchId?: string;
  public phoneNumber?: string | null;
  public messagingProfileId?: string | null;
  public numberOrderId?: string | null;
  public verificationId?: string | null;
  public status?: string;
  public reason?: string | null;
  public details?: string | null;
  public requestedAt?: Date | null;
  public checkedAt?: Date | null;
}
