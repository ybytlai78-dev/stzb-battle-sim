import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel: string): string => readFileSync(`${ROOT}${rel}`, 'utf8');

describe('SP祝融夫人阵营', () => {
  it('网页数据：SP祝融夫人是蜀，普通祝融夫人仍是群', () => {
    const heroes = JSON.parse(read('web/data/heroes.json')) as { id: string; name: string; faction: string }[];
    expect(heroes.find((h) => h.id === 'h102016')).toMatchObject({ name: 'SP祝融夫人', faction: '蜀' });
    expect(heroes.find((h) => h.id === 'h494')).toMatchObject({ name: '祝融夫人', faction: '群' });
  });

  it('源头数据与生成的建库 SQL 同为蜀，重跑生成脚本不回退', () => {
    const source = JSON.parse(read('dateyuan/hero_growth_verified.json')) as {
      hero_id: number;
      name: string;
      faction: string;
    }[];
    expect(source.find((h) => h.hero_id === 102016)).toMatchObject({ name: 'SP祝融夫人', faction: '蜀' });
    expect(source.find((h) => h.hero_id === 494)).toMatchObject({ name: '祝融夫人', faction: '群' });
    expect(read('scripts/seed_heroes.sql')).toMatch(/\('h102016', 'SP祝融夫人', '5星', 2\.5, '蜀',/);
  });
});
