import { describe, expect, it } from 'vitest';
import type { SonosDevice } from '@svrooij/sonos/lib/index.js';
import { readZoneGroups } from '../src/zoneGroups.js';

const deviceReporting = (xml: string) => ({
  ZoneGroupTopologyService: { GetZoneGroupState: async () => ({ ZoneGroupState: xml }) },
}) as unknown as SonosDevice;

describe('readZoneGroups', () => {
  it('reads coordinator and visible members of each group', async () => {
    const xml = '<ZoneGroupState><ZoneGroups>'
      + '<ZoneGroup Coordinator="RINCON_A" ID="RINCON_A:1">'
      + '<ZoneGroupMember UUID="RINCON_B" Location="http://b" ZoneName="Julian &amp; Ennio" Icon="">'
      + '<Satellite UUID="RINCON_S" ZoneName="Sub"/></ZoneGroupMember>'
      + '<ZoneGroupMember UUID="RINCON_A" ZoneName="Living Room"/>'
      + '<ZoneGroupMember UUID="RINCON_P" ZoneName="Living Room" Invisible="1"/>'
      + '</ZoneGroup>'
      + '<ZoneGroup Coordinator="RINCON_C" ID="RINCON_C:2"><ZoneGroupMember UUID="RINCON_C" ZoneName="Office"/></ZoneGroup>'
      + '</ZoneGroups><VanishedDevices></VanishedDevices></ZoneGroupState>';

    expect(await readZoneGroups(deviceReporting(xml))).toEqual([
      { coordinator: 'RINCON_A', members: [{ uuid: 'RINCON_B', name: 'Julian & Ennio' }, { uuid: 'RINCON_A', name: 'Living Room' }] },
      { coordinator: 'RINCON_C', members: [{ uuid: 'RINCON_C', name: 'Office' }] },
    ]);
  });
});
