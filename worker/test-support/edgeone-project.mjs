import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { buildEdgeOneOutput } from '../../scripts/build-edgeone.mjs';

// Exercise both production builds without replacing the developer's build.
export async function buildTestProject(env) {
  const project = mkdtempSync(join(tmpdir(), 'eo-build-'));
  after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, 'frontend', 'dist'), { recursive: true });
  writeFileSync(join(project, 'frontend', 'dist', 'index.html'), '<!doctype html>');
  writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}');
  await buildEdgeOneOutput({ project, env });
  return project;
}
