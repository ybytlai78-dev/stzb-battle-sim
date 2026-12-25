import { expect, it } from 'vitest';
import { runBattle } from '../src/engine/combat';
import { buildGeneral } from '../web/heroes';

it('追击发动率按本场本战法成功次数累加，连击立即生效，基础率不超过 100%', () => {
  const attacker = buildGeneral('h671', ['jiji_qihou', 'xianqu_tuji'], {}, '大营');
  const target = buildGeneral('h23', [], {}, '大营');
  attacker.attackRange = target.attackRange = 6;
  target.defense = 450;
  for (const seed of [2, 1]) {
    const { events } = runBattle({ myTeam: [attacker], enemyTeam: [target], seed, maxRounds: 8 });
    let casts = 0;
    let misses = 0;
    let other = 0;
    for (const e of events) {
      if (e.type !== 'skill_trigger') continue;
      if (e.skillId === 'nulang_fadi') {
        expect(e.baseRate).toBe(Math.min(100, 40 + casts * 10));
        if (e.success) casts++;
        else misses++;
      } else if (e.skillId === 'jiji_qihou') {
        expect(e.baseRate).toBe(35);
        other++;
      }
    }
    expect(casts).toBeGreaterThan(6);
    expect(misses).toBeGreaterThan(0);
    expect(other).toBeGreaterThan(0);
  }
});
