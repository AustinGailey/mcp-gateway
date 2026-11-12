import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';
import { loadConfig, parseConfig } from '../src/config.ts';

const env = {
  UPSTREAM_OPS_URL: 'http://ops.test/mcp',
  UPSTREAM_OPS_TOKEN: 'x',
  UPSTREAM_FINANCE_URL: 'http://finance.test/mcp',
  UPSTREAM_FINANCE_TOKEN: 'y',
};

describe('shipped configuration', () => {
  it('config/gateway.yaml loads with its built-in defaults', () => {
    const config = loadConfig('config/gateway.yaml', {});
    expect(Object.keys(config.upstreams)).toEqual(['ops', 'finance']);
    expect(config.upstreams.ops!.headers.Authorization).toBe('Bearer dev-ops-secret');
  });

  it('the Kubernetes ConfigMap holds a valid policy equal to the sample one', () => {
    const docs = parseAllDocuments(readFileSync('deploy/k8s/base/config.yaml', 'utf8')).map((d) => d.toJS());
    const k8s = parseConfig(docs[0].data['gateway.yaml'], env);
    const sample = loadConfig('config/gateway.yaml', env);
    expect(k8s.roles).toEqual(sample.roles);
    expect(k8s.pricing).toEqual(sample.pricing);
  });
});
