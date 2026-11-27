import { API } from 'homebridge';

import { PLATFORM_NAME } from './settings.js';
import { SonosControlPlatform } from './platform.js';

export default (api: API) => {
  api.registerPlatform(PLATFORM_NAME, SonosControlPlatform);
};
