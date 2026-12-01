import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { readRte } from '../../src/rte';
import { download, open, openExport } from './files';

test('edits and clears planned arrivals, restores them on undo, and locates conflicting targets', async ({
  page,
}) => {
  await page.goto('/');
  await open(page, 'plan.rte', await readFile(new URL('../rte/vectors/c.rte', import.meta.url)));
  const rows = page.locator('.station-row');
  const arrival = page.getByLabel('Planned arrival (from start)', { exact: true });
  await rows.filter({ hasText: 'Start' }).click();
  await expect(arrival).toHaveCount(0);
  await rows.filter({ hasText: 'CP1' }).click();
  await expect(arrival).toHaveValue('0:07:00');
  await page.getByRole('checkbox', { name: 'Stage boundary', exact: true }).click();
  await expect(arrival).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Stage boundary', exact: true }).click();
  await expect(arrival).toHaveValue('');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await undo.click();
  await undo.click();
  await expect(arrival).toHaveValue('0:07:00');
  await arrival.fill('26:00:01');
  await arrival.press('Enter');
  const dialog = await openExport(page);
  await expect(dialog.getByRole('button', { name: 'Download RTE' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Show in inspector' }).click();
  await expect(page.locator('.inspector').getByLabel('Name', { exact: true })).toHaveValue('Finish');
  await expect(arrival).toHaveValue('0:15:00');
  await arrival.fill('26:60:00');
  await arrival.press('Enter');
  await expect(arrival).toHaveValue('0:15:00');
  await arrival.fill('');
  await arrival.press('Enter');
  const result = readRte((await download(page, 'Download RTE')).bytes);
  expect(result.stations.map((station) => station.plannedArrivalElapsedS)).toEqual([
    undefined,
    93601,
    undefined,
  ]);
});
