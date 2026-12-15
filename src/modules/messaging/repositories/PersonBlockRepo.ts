import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { PersonBlock } from "../models/index.js";

@injectable()
export class PersonBlockRepo {
  public async loadForPerson(churchId: string, personId: string): Promise<PersonBlock[]> {
    if (!personId) return [];
    return getDb().selectFrom("personBlocks").selectAll().where("churchId", "=", churchId).where("personId", "=", personId).orderBy("dateCreated", "desc").execute();
  }

  // Whom this person has blocked. Empty for a signed-out caller.
  public async loadBlockedIds(churchId: string, personId?: string): Promise<Set<string>> {
    if (!churchId || !personId) return new Set();
    const rows = await getDb().selectFrom("personBlocks").select("blockedPersonId").where("churchId", "=", churchId).where("personId", "=", personId).execute();
    return new Set(rows.map((r) => r.blockedPersonId));
  }

  // Who has blocked this person: one lookup on ix_personBlocks_blocked, used to keep their messages from notifying those people.
  public async loadBlockerIds(churchId: string, blockedPersonId?: string): Promise<Set<string>> {
    if (!churchId || !blockedPersonId) return new Set();
    const rows = await getDb().selectFrom("personBlocks").select("personId").where("churchId", "=", churchId).where("blockedPersonId", "=", blockedPersonId).execute();
    return new Set(rows.map((r) => r.personId));
  }

  // True when either of the two has blocked the other.
  public async eitherBlocked(churchId: string, a: string, b: string): Promise<boolean> {
    if (!a || !b) return false;
    const row = await getDb().selectFrom("personBlocks").select("id").where("churchId", "=", churchId)
      .where((eb) => eb.or([
        eb.and([eb("personId", "=", a), eb("blockedPersonId", "=", b)]),
        eb.and([eb("personId", "=", b), eb("blockedPersonId", "=", a)])
      ])).executeTakeFirst();
    return !!row;
  }

  // Blocking twice is harmless: the pair is unique.
  public async block(churchId: string, personId: string, blockedPersonId: string): Promise<PersonBlock> {
    const model: PersonBlock = { id: UniqueIdHelper.shortId(), churchId, personId, blockedPersonId };
    await getDb().insertInto("personBlocks").values({ id: model.id, churchId, personId, blockedPersonId, dateCreated: sql<Date>`NOW()` })
      .onDuplicateKeyUpdate({ blockedPersonId }).execute();
    return model;
  }

  public async unblock(churchId: string, personId: string, blockedPersonId: string): Promise<void> {
    await getDb().deleteFrom("personBlocks").where("churchId", "=", churchId).where("personId", "=", personId).where("blockedPersonId", "=", blockedPersonId).execute();
  }
}
