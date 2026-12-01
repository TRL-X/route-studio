import { Button, Callout, Flex, Link, Progress, Text } from '@radix-ui/themes';
import { mapRadius } from '../../maps/corridor';
import { RouteMapPreview } from './RouteMapPreview';
import type { Lang } from '../../i18n';
import { deviceStrings } from './deviceStrings';
import type { DeviceControls } from './useDeviceRoutes';

export function RouteMapPanel({ device, lang }: { device: DeviceControls; lang: Lang }) {
  const { state, session } = device,
    t = deviceStrings[lang],
    draft = state.mapDraft;
  if (!draft) return null;
  const kib = (bytes: number) => (bytes / 1024).toLocaleString(lang, { maximumFractionDigits: 1 });
  const working = !!draft.stage;
  const status =
    draft.stage === 'download' ? t.mapReading : draft.stage === 'generate' ? t.mapGenerating : '';
  return (
    <Flex direction="column" gap="2" className="route-map-panel">
      <Text weight="bold">{draft.route.name || t.unnamed}</Text>
      <Text size="2">
        {draft.info.size ? t.mapInstalled.replace('{size}', kib(draft.info.size)) : t.noMap}
      </Text>
      <label className="route-map-radius">
        <Text size="2">{t.mapRadius}</Text>
        <Text size="2" weight="medium">
          {draft.radius} m
        </Text>
        <input
          type="range"
          min={mapRadius.min}
          max={mapRadius.max}
          step={1}
          value={draft.radius}
          disabled={!state.connected || state.busy === 'uploading'}
          aria-label={t.mapRadius}
          aria-valuetext={draft.radius + ' m'}
          onChange={(e) => session.setMapRadius(e.currentTarget.valueAsNumber)}
        />
        <Text size="1" color="gray">
          {mapRadius.min} m
        </Text>
        <Text size="1" color="gray" align="right">
          {mapRadius.max} m
        </Text>
      </label>
      {draft.preview && (
        <RouteMapPreview
          key={draft.route.id}
          preview={draft.preview}
          roads={draft.roads}
          radius={draft.radius}
          lang={lang}
        />
      )}
      {working && (
        <Text size="2" role="status">
          {status}
        </Text>
      )}
      {working && draft.total > 0 && (
        <Progress aria-label={status} value={(draft.done / draft.total) * 100} />
      )}
      {draft.preview && (
        <>
          <Flex justify="between" gap="2" wrap="wrap">
            <Text size="2" role="status">
              {draft.result && t.mapPackage.replace('{size}', kib(draft.result.bytes.length))}
            </Text>
            <Text size="1" color="gray">
              <Link href="https://openfreemap.org/" target="_blank" rel="noreferrer">
                OpenFreeMap
              </Link>
              {' · '}
              <Link href="https://openmaptiles.org/" target="_blank" rel="noreferrer">
                © OpenMapTiles
              </Link>
              {' · '}
              <Link href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
                © OpenStreetMap contributors
              </Link>
            </Text>
          </Flex>
          {draft.info.size > 0 && (
            <Callout.Root color="amber">
              <Callout.Text>{t.mapReplaceHelp}</Callout.Text>
            </Callout.Root>
          )}
        </>
      )}
      <Flex gap="2" wrap="wrap">
        <Button
          color={draft.info.size ? 'amber' : 'blue'}
          disabled={!draft.result || !!state.busy || !state.connected}
          onClick={() => void session.installMap()}
        >
          {draft.info.size ? t.mapReplace : t.mapInstall}
        </Button>
        {!working && !draft.result && (
          <Button
            variant="surface"
            disabled={!!state.busy || !state.connected}
            onClick={() => void session.retryMap()}
          >
            {t.mapRetry}
          </Button>
        )}
        <Button
          variant="soft"
          color="gray"
          disabled={!!state.busy && state.busy !== 'mapping'}
          onClick={session.closeMap}
        >
          {working ? t.mapCancel : t.mapBack}
        </Button>
      </Flex>
    </Flex>
  );
}
