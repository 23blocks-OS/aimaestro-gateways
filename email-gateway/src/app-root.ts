/** The gateway's folder: .env, routing.yaml and ui/dist are found from here */

import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

// Set by the release bundle (scripts/build-release.mjs): there every module shares the bundle file's URL
declare const __EMAIL_GATEWAY_BUNDLE__: boolean | undefined;

const here = dirname(fileURLToPath(import.meta.url));

/** email-gateway/ when run from src/ or dist/; the bundle's own folder when run as the release file */
export const APP_ROOT = typeof __EMAIL_GATEWAY_BUNDLE__ !== 'undefined' ? here : resolve(here, '..');
