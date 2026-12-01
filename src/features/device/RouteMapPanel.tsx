import { Button, Callout, Flex, Link, Progress, Text } from '@radix-ui/themes';
import { useEffect, useState } from 'react';
import type { Lang } from '../../i18n';
import { deviceStrings } from './deviceStrings';
import type { DeviceControls } from './useDeviceRoutes';

export function RouteMapPanel({ device, lang }: { device: DeviceControls; lang: Lang }) {
  const { state, session } = device,
    t = deviceStrings[lang],
    draft = state.mapDraft;
  const image = draft?.result?.image;
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!image) {
      setUrl('');
      return;
    }
    const objectUrl = URL.createObjectURL(image);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [image]);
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
      <Text size="2" color="gray">
        {t.mapCoverageHelp}
      </Text>
      {working && (
        <Text size="2" role="status">
          {status}
        </Text>
      )}
      {working && draft.total > 0 && (
        <Progress aria-label={status} value={(draft.done / draft.total) * 100} />
      )}
      {draft.result && (
        <>
          {url && <img className="route-map-preview" src={url} alt={t.mapAlt} />}
          <Flex justify="between" gap="2" wrap="wrap">
            <Text size="2">{t.mapPackage.replace('{size}', kib(draft.result.bytes.length))}</Text>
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
        {!working &&
          (draft.result ? (
            <Button
              color={draft.info.size ? 'amber' : 'blue'}
              disabled={!!state.busy || !state.connected}
              onClick={() => void session.installMap()}
            >
              {draft.info.size ? t.mapReplace : t.mapInstall}
            </Button>
          ) : (
            <Button disabled={!!state.busy || !state.connected} onClick={() => void session.generateMap()}>
              {t.mapGenerate}
            </Button>
          ))}
        <Button variant="soft" color="gray" disabled={!!state.busy && !working} onClick={session.closeMap}>
          {working ? t.mapCancel : t.mapBack}
        </Button>
      </Flex>
    </Flex>
  );
}
