import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';

type Point = { x: number; y: number };
type View = Point & { scale: number };
type Gesture = { anchor: Point; distance: number; view: View };

const initialView: View = { x: 0, y: 0, scale: 1 };
const maxZoom = 4;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const center = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function zoomFrom(view: View, from: Point, to: Point, target: number): View {
  const scale = clamp(target, 1, maxZoom);
  const factor = scale / view.scale;
  return { scale, x: to.x - (from.x - view.x) * factor, y: to.y - (from.y - view.y) * factor };
}

export function PhotoViewer({ src, previewSrc, alt, onSwipe }: {
  src: string; previewSrc?: string; alt: string; onSwipe?: (direction: -1 | 1) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const view = useRef(initialView);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | undefined>(undefined);
  const pinched = useRef(false);
  const [zoom, setZoom] = useState(1);
  const [loaded, setLoaded] = useState(false);

  const apply = useCallback((next: View, animate = false) => {
    const region = frame.current;
    const photo = image.current;
    if (!region || !photo?.naturalWidth) return;
    const fit = Math.min(region.clientWidth / photo.naturalWidth, region.clientHeight / photo.naturalHeight);
    const maxX = Math.max(0, (photo.naturalWidth * fit * next.scale - region.clientWidth) / 2);
    const maxY = Math.max(0, (photo.naturalHeight * fit * next.scale - region.clientHeight) / 2);
    const x = clamp(next.x, -maxX, maxX);
    const y = clamp(next.y, -maxY, maxY);
    view.current = { x, y, scale: next.scale };
    photo.dataset.zoomAnimation = String(animate);
    photo.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${next.scale})`;
  }, []);

  useEffect(() => {
    const region = frame.current;
    if (!region) return;
    const observer = new ResizeObserver(() => apply(view.current));
    observer.observe(region);
    return () => observer.disconnect();
  }, [apply]);

  function point(event: PointerEvent<HTMLDivElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
  }

  function reanchor() {
    const [a, b] = pointers.current.values();
    gesture.current = a ? {
      anchor: b ? center(a, b) : a,
      distance: b ? Math.max(1, distance(a, b)) : 0,
      view: view.current,
    } : undefined;
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    if (!pointers.current.has(event.pointerId)) return;
    const start = gesture.current;
    pointers.current.delete(event.pointerId);
    reanchor();
    if (pointers.current.size) return;
    if (!cancelled && !pinched.current && start?.view.scale === 1 && onSwipe) {
      const end = point(event);
      const dx = end.x - start.anchor.x;
      const dy = end.y - start.anchor.y;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) onSwipe(dx < 0 ? 1 : -1);
    }
    pinched.current = false;
    setZoom(view.current.scale);
  }

  function step(factor: number) {
    const origin = { x: 0, y: 0 };
    apply(zoomFrom(view.current, origin, origin, view.current.scale * factor), true);
    setZoom(view.current.scale);
  }

  return <>
    <div className="photo-viewport" ref={frame}
      onPointerDown={event => {
        if (event.button !== 0 || pointers.current.size === 2) return;
        pointers.current.set(event.pointerId, point(event));
        event.currentTarget.setPointerCapture(event.pointerId);
        pinched.current ||= pointers.current.size === 2;
        reanchor();
      }}
      onPointerMove={event => {
        const start = gesture.current;
        if (!start || !pointers.current.has(event.pointerId)) return;
        pointers.current.set(event.pointerId, point(event));
        const [a, b] = pointers.current.values();
        if (!a) return;
        if (b) {
          apply(zoomFrom(start.view, start.anchor, center(a, b), start.view.scale * distance(a, b) / start.distance));
        } else if (start.view.scale > 1) {
          apply({ scale: start.view.scale, x: start.view.x + a.x - start.anchor.x, y: start.view.y + a.y - start.anchor.y });
        }
      }}
      onPointerUp={finish}
      onPointerCancel={event => finish(event, true)}
      onLostPointerCapture={event => finish(event, true)}>
      {!loaded && previewSrc && <img className="gallery-preview" draggable={false} src={previewSrc} alt="" />}
      <img className="gallery-image" data-loading={!loaded && !!previewSrc} draggable={false} src={src} alt={alt} ref={image} onLoad={() => {
        apply(view.current);
        setLoaded(true);
      }} />
    </div>
    <div className="photo-zoom" role="group" aria-label="Масштаб фотографии">
      <button type="button" className="icon-btn" onClick={() => step(1 / 1.5)} disabled={!loaded || zoom <= 1} aria-label="Отдалить фото">−</button>
      <button type="button" className="icon-btn" onClick={() => step(1.5)} disabled={!loaded || zoom >= maxZoom} aria-label="Приблизить фото">+</button>
    </div>
  </>;
}
