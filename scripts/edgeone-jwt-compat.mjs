import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const EXPECTED_HONO_VERSION = '4.13.28';
const EXPECTED_IS_CRYPTO_KEY = `function isCryptoKey(key) {
\tif (getRuntimeKey() === "node" && !!crypto.webcrypto) return key instanceof crypto.webcrypto.CryptoKey;
\treturn key instanceof CryptoKey;
}`;
const COMPATIBLE_IS_CRYPTO_KEY = EXPECTED_IS_CRYPTO_KEY.replace(
  'function isCryptoKey(key) {',
  `function isCryptoKey(key) {
  // EdgeOne may omit the global constructor even when crypto.subtle exists.
  if (key === null || (typeof key !== "object" && typeof key !== "function")) return false;`,
);
const EXPECTED_HMAC_ALGORITHMS = `function getKeyAlgorithm(name) {
\tswitch (name) {
\t\tcase "HS256": return {
\t\t\tname: "HMAC",
\t\t\thash: { name: "SHA-256" }
\t\t};
\t\tcase "HS384": return {
\t\t\tname: "HMAC",
\t\t\thash: { name: "SHA-384" }
\t\t};
\t\tcase "HS512": return {
\t\t\tname: "HMAC",
\t\t\thash: { name: "SHA-512" }
\t\t};`;
// Keep Hono's algorithms and only adjust the EO runtime's hash parameter shape.
const COMPATIBLE_HMAC_ALGORITHMS = EXPECTED_HMAC_ALGORITHMS.replace(
  /hash: \{ name: "(SHA-(?:256|384|512))" \}/g,
  'hash: "$1"',
);

export function patchHonoJws(source, packageInfo) {
  if (packageInfo.name !== 'hono' || packageInfo.version !== EXPECTED_HONO_VERSION) {
    throw new Error(`EdgeOne JWT compatibility requires hono@${EXPECTED_HONO_VERSION}; review the adapter before upgrading`);
  }
  const occurrences = source.split(EXPECTED_IS_CRYPTO_KEY).length - 1;
  if (occurrences !== 1) {
    throw new Error('Hono isCryptoKey source changed; review the EdgeOne JWT compatibility adapter');
  }
  if (source.split(EXPECTED_HMAC_ALGORITHMS).length - 1 !== 1) {
    throw new Error('Hono HMAC algorithm source changed; review the EdgeOne JWT compatibility adapter');
  }
  return source
    .replace(EXPECTED_IS_CRYPTO_KEY, COMPATIBLE_IS_CRYPTO_KEY)
    .replace(EXPECTED_HMAC_ALGORITHMS, COMPATIBLE_HMAC_ALGORITHMS);
}

export function honoCryptoKeyCompatibilityPlugin() {
  let patchedModules = 0;
  return {
    name: 'edgeone-hono-crypto-key-compatibility',
    setup(build) {
      build.onStart(() => { patchedModules = 0; });
      build.onLoad({ filter: /[\\/]node_modules[\\/]hono[\\/]dist[\\/]utils[\\/]jwt[\\/]jws\.js$/ }, async args => {
        const [source, packageText] = await Promise.all([
          readFile(args.path, 'utf8'),
          readFile(resolve(dirname(args.path), '../../../package.json'), 'utf8'),
        ]);
        const contents = patchHonoJws(source, JSON.parse(packageText));
        patchedModules += 1;
        return { contents, loader: 'js', resolveDir: dirname(args.path) };
      });
      build.onEnd(() => {
        if (patchedModules !== 1) {
          return { errors: [{ text: `Expected one Hono JWT compatibility patch, applied ${patchedModules}; review the EdgeOne bundle` }] };
        }
        return {};
      });
    },
  };
}
