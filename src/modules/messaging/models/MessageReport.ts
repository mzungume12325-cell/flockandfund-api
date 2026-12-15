// A member's report of a message (Flock & Fund, App Review guideline 1.2).
// reason: harassment | inappropriate | spam | other. status: open | dismissed | removed.
export class MessageReport {
  public id?: string;
  public churchId?: string;
  public messageId?: string;
  public conversationId?: string | null;
  public contentType?: string | null;
  public contentId?: string | null;
  public reportedPersonId?: string | null;
  public reportedDisplayName?: string | null;
  public reportedByPersonId?: string;
  public reason?: string;
  public note?: string | null;
  public messageContent?: string | null;
  public messageTimeSent?: Date | null;
  public status?: string;
  public resolvedByPersonId?: string | null;
  public resolvedAt?: Date | null;
  public dateCreated?: Date;
}
