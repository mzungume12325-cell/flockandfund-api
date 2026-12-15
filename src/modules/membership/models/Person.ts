import { ContactInfo } from "./ContactInfo.js";
import { Name } from "./Name.js";
import { FormSubmission } from "../models/FormSubmission.js";

export class Person {
  public id?: string;
  public churchId?: string;
  public name?: Name;
  public contactInfo?: ContactInfo;
  public birthDate?: Date;
  public gender?: string;
  public maritalStatus?: string;
  public anniversary?: Date;
  public membershipStatus?: string;
  public grade?: string;
  public school?: string;
  public householdId?: string;
  public householdRole?: string;
  public campusId?: string;
  public photoUpdated?: Date;
  public dateAdded?: Date;
  public photo?: string;
  public importKey?: string;
  public removed?: boolean;
  public conversationId?: string;
  public optedOut?: boolean;
  public smsOptedOut?: boolean;
  // Flock & Fund: when and how the person agreed to get texts (member, staff, text). Texts only go to people who agreed.
  public smsConsentDate?: Date;
  public smsConsentSource?: string;
  // Admin-set: this person can neither start nor receive new private conversations (ChurchAppsSupport#1680).
  public disablePrivateMessages?: boolean;
  public allowDirectMessages?: boolean;
  public nametagNotes?: string;
  public donorNumber?: string;
  public formSubmissions?: FormSubmission[];
  public email?: string;
}
