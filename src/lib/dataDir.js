import fs from 'node:fs';
import path from 'node:path';

/**
 * Where uploads are kept. Hostinger runs each deploy from a new folder,
 * /home/USER/domains/SITE/hbuilds/versions/ID/..., so a relative folder there would lose every
 * photo on the next deploy. In that case the folder is placed in /home/USER instead.
 */
export function resolveDataDir(root, setting = './data') {
  const local = path.resolve(root, setting);
  if (path.isAbsolute(setting)) return local;
  const home = root.replaceAll('\\', '/').match(/^(.*?)\/domains\/[^/]+\/hbuilds\//)?.[1];
  if (!home) return local;
  const permanent = path.join(home, path.basename(setting) === 'data' ? 'photo-data' : path.basename(setting));
  try {
    fs.mkdirSync(permanent, { recursive: true });
    fs.accessSync(permanent, fs.constants.W_OK);
    return permanent;
  } catch (err) {
    console.error(`WARNING: cannot use ${permanent} (${err.code}). Photos in ${local} will be lost on the next deploy.`);
    return local;
  }
}
