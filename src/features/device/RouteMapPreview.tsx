import { Flex, IconButton } from '@radix-ui/themes';
import { Maximize, Minus, Plus } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { strings, type Lang } from '../../i18n';
import { mapRadius } from '../../maps/corridor';
import type { PreviewRoute, PreviewTile } from '../../maps/preview';
import { deviceStrings } from './deviceStrings';

export function RouteMapPreview({
  preview,
  roads,
  radius,
  lang,
}: {
  preview: PreviewRoute;
  roads: PreviewTile[];
  radius: number;
  lang: Lang;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pixels, setPixels] = useState({ width: 0, ratio: 1 });
  useLayoutEffect(() => {
    const el = canvas.current!;
    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      setPixels({ width: Math.round(el.clientWidth * ratio), ratio });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const route = useMemo(() => new Path2D(preview.path), [preview]);
  const paths = useMemo(() => new WeakMap<PreviewTile, Path2D>(), [preview]);
  const [west, north, east, south] = preview.bounds;
  const initial = { x: (east + west) / 2, y: (north + south) / 2, zoom: 1 };
  const [camera, setCamera] = useState(initial);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const fit = Math.max(east - west + 2.2 * mapRadius.max, (south - north + 2.2 * mapRadius.max) * 3);
  const width = fit / camera.zoom,
    height = width / 3;
  const zoom = (factor: number) =>
    setCamera((c) => ({ ...c, zoom: Math.max(1, Math.min(4096, c.zoom * factor)) }));
  // The raster is shared across radius changes. Panning, zooming and resizing start a new view.
  const layer = useMemo(() => {
    const surface = document.createElement('canvas');
    surface.width = pixels.width;
    surface.height = Math.round(pixels.width / 3);
    const scale = pixels.width / width;
    const matrix = new DOMMatrix([
      scale,
      0,
      0,
      scale,
      surface.width / 2 - camera.x * scale,
      surface.height / 2 - camera.y * scale,
    ]);
    return { surface, matrix, scale, count: 0 };
  }, [pixels, width, camera.x, camera.y]);
  useLayoutEffect(() => {
    const el = canvas.current!;
    const { surface, matrix, scale } = layer;
    if (!scale) return;
    const frame = requestAnimationFrame(() => {
      const background = surface.getContext('2d')!;
      background.setTransform(matrix);
      background.strokeStyle = '#64746e';
      background.lineWidth = (1.3 * pixels.ratio) / scale;
      for (; layer.count < roads.length; layer.count++) {
        const tile = roads[layer.count],
          [left, top, right, bottom] = tile.bounds;
        if (
          right < camera.x - width / 2 ||
          left > camera.x + width / 2 ||
          bottom < camera.y - height / 2 ||
          top > camera.y + height / 2
        )
          continue;
        let path = paths.get(tile);
        if (!path) {
          path = new Path2D(tile.path);
          paths.set(tile, path);
        }
        background.stroke(path);
      }
      const ctx = el.getContext('2d')!;
      ctx.resetTransform();
      ctx.clearRect(0, 0, el.width, el.height);
      ctx.drawImage(surface, 0, 0);
      ctx.setTransform(matrix);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 2 * radius;
      ctx.globalCompositeOperation = 'destination-in';
      ctx.strokeStyle = 'white';
      ctx.stroke(route);
      ctx.globalCompositeOperation = 'destination-over';
      ctx.strokeStyle = '#dbe9e4';
      ctx.stroke(route);
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = '#0857aa';
      ctx.lineWidth = (2.5 * pixels.ratio) / scale;
      ctx.stroke(route);
    });
    return () => cancelAnimationFrame(frame);
  }, [layer, roads, paths, route, radius, camera, width, height, pixels]);
  const t = strings[lang];
  return (
    <div className="route-map-view">
      <canvas
        ref={canvas}
        width={pixels.width}
        height={Math.round(pixels.width / 3)}
        className="route-map-preview"
        role="img"
        aria-label={deviceStrings[lang].mapAlt}
        tabIndex={0}
        onKeyDown={(event) => {
          const moves: Record<string, number[]> = {
            ArrowLeft: [-1, 0],
            ArrowRight: [1, 0],
            ArrowUp: [0, -1],
            ArrowDown: [0, 1],
          };
          const move = moves[event.key];
          if (move) {
            event.preventDefault();
            setCamera((c) => ({ ...c, x: c.x + (move[0] * width) / 5, y: c.y + (move[1] * height) / 5 }));
          }
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const last = drag.current,
            scale = e.currentTarget.clientWidth / width;
          if (!last || last.id !== e.pointerId || !scale) return;
          const dx = (last.x - e.clientX) / scale,
            dy = (last.y - e.clientY) / scale;
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
          setCamera((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      />
      <Flex className="route-map-navigation" gap="1">
        <IconButton size="1" variant="surface" aria-label={t.zoomIn} onClick={() => zoom(2)}>
          <Plus size={16} />
        </IconButton>
        <IconButton
          size="1"
          variant="surface"
          aria-label={t.zoomOut}
          onClick={() => zoom(0.5)}
          disabled={camera.zoom <= 1}
        >
          <Minus size={16} />
        </IconButton>
        <IconButton size="1" variant="surface" aria-label={t.fitRoute} onClick={() => setCamera(initial)}>
          <Maximize size={14} />
        </IconButton>
      </Flex>
    </div>
  );
}
