import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";

interface ServiceLoader {
  loadAll(churchId: string): Promise<{ id: string; campusId?: string | null }[]>;
}

export class CheckinTimeZoneHelper {
  /** Today at the church and at each campus: usually one day, two late in the evening when their zones differ. For lookups that don't know the service. */
  static async todays(churchId: string): Promise<string[]> {
    const zones = [await ChurchClock.zone(churchId)];
    try {
      zones.push(...Object.values(await getMembershipModuleGateway().loadCampusTimeZones(churchId)).filter((z) => ChurchClock.usable(z)));
    } catch (error) {
      console.error("CheckinTimeZoneHelper: campus time zones not loaded, using the church's", error);
    }
    return [...new Set(zones.map((z) => ChurchClock.day(z)))];
  }

  // Returns the zone each service time's check-in window and filing day are measured in: its service's campus
  // zone, then the church's zone as ChurchClock works it out. Zones that are not real ones are skipped.
  // The campus comes first because most churches had America/New_York backfilled as their church zone.
  static async load(churchId: string, serviceRepo: ServiceLoader): Promise<(serviceTime: { serviceId?: string | null }) => string> {
    const fallback = await ChurchClock.zone(churchId);
    let campusZones: Record<string, string> = {};
    const serviceCampus: Record<string, string> = {};
    // Every check-in asks for its day here, so a failed campus lookup falls back to the church's zone instead of refusing it.
    try {
      const [zones, services] = await Promise.all([getMembershipModuleGateway().loadCampusTimeZones(churchId), serviceRepo.loadAll(churchId)]);
      campusZones = zones;
      services.forEach((s) => { if (s.campusId) serviceCampus[s.id] = s.campusId; });
    } catch (error) {
      console.error("CheckinTimeZoneHelper: campus time zones not loaded, using the church's", error);
    }
    return (serviceTime) => ChurchClock.pick(campusZones[serviceCampus[serviceTime.serviceId ?? ""]], fallback);
  }
}
