import * as path from 'node:path';
import { type Config, type Loaded, resolveIn } from './config';
import { type Db, openDb } from './db';
import type { KeyPaths } from './util/seal';
import { secret } from './util/secrets';

/** Everything a module needs, passed explicitly. There are no other globals. */
export interface Ctx {
  cfg: Config;
  home: string;
  db: Db;
  secretsFile: string;
  dataDir: string;
  keys: KeyPaths;
  secret(name: string): string | undefined;
}

export function makeCtx(loaded: Loaded): Ctx {
  const { cfg, home } = loaded;
  const secretsFile = resolveIn(home, cfg.secretsFile);
  const dataDir = resolveIn(home, cfg.dataDir);
  const keys: KeyPaths = {
    publicKey: path.join(dataDir, 'keys', 'sealing-public.pem'),
    // The private key path can be moved off the data folder (for example to a folder only the worker account reads).
    privateKey: secret(secretsFile, 'ORGSMITH_SEALING_PRIVATE_KEY_FILE') || path.join(dataDir, 'keys', 'sealing-private.pem'),
  };
  return { cfg, home, db: openDb(cfg, secretsFile), secretsFile, dataDir, keys, secret: (n) => secret(secretsFile, n) };
}
