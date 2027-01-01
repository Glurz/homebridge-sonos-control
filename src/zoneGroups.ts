import {SonosDevice} from '@svrooij/sonos/lib/index.js';

export interface ZoneGroup {
  coordinator: string;
  members: { uuid: string; name: string }[];
}

// Read live: the library's group info is stale after group changes, and its GetParsedZoneGroupState throws
// "Error parsing ZoneGroup" while groups change (seen on real devices).
export async function readZoneGroups(device: SonosDevice): Promise<ZoneGroup[]> {
  const {ZoneGroupState: xml} = await device.ZoneGroupTopologyService.GetZoneGroupState();
  return [...String(xml).matchAll(/<ZoneGroup\s([^>]*)>(.*?)<\/ZoneGroup>/gs)].map(([, groupAttributes, content]) => ({
    coordinator: attribute(groupAttributes, 'Coordinator'),
    members: [...content.matchAll(/<ZoneGroupMember\s([^>]*?)\/?>/g)]
      .map(([, memberAttributes]) => memberAttributes)
      .filter(memberAttributes => attribute(memberAttributes, 'Invisible') !== '1')
      .map(memberAttributes => ({
        uuid: attribute(memberAttributes, 'UUID'),
        name: attribute(memberAttributes, 'ZoneName').replace(/&amp;/g, '&'),
      })),
  }));
}

function attribute(attributes: string, name: string) {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1] ?? '';
}
