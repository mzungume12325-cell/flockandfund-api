// personId has blocked blockedPersonId: the blocked person's messages are hidden from personId, and the blocked
// person cannot start or continue a private conversation with them (Flock & Fund, App Review guideline 1.2).
export class PersonBlock {
  public id?: string;
  public churchId?: string;
  public personId?: string;
  public blockedPersonId?: string;
  public dateCreated?: Date;
}
