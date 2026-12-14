import { useLayoutEffect, useRef, type PointerEvent, type TouchEvent } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from './icons';

export const tabs: { path: string; label: string; icon: IconName }[] = [
  { path: '/', label: 'Главная', icon: 'home' },
  { path: '/history', label: 'История', icon: 'photo' },
  { path: '/chat', label: 'Чат', icon: 'chat' },
  { path: '/together', label: 'Вместе', icon: 'heart' },
  { path: '/plans', label: 'Планы', icon: 'calendar' },
  { path: '/profile', label: 'Профиль', icon: 'user' },
];

type Slot = { x: number; width: number };
type Gesture = { id: number; index: number; x: number; y: number; left: number; dragging: boolean };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function TabBar({ active, prepare }: { active: number; prepare: (path: string) => void }) {
  const navigate = useNavigate();
  const nav = useRef<HTMLElement>(null);
  const slots = useRef<Slot[]>([]);
  const gesture = useRef<Gesture | undefined>(undefined);
  const suppressClick = useRef(0);

  function draw(center: number, width: number) {
    const element = nav.current;
    if (!element) return;
    const left = clamp(center - width / 2, 1, element.clientWidth - width - 1);
    element.style.setProperty('--indicator-x', `${left}px`);
    element.style.setProperty('--indicator-width', `${width}px`);
  }

  useLayoutEffect(() => {
    const element = nav.current!;
    function measure() {
      slots.current = Array.from(element.querySelectorAll('a'), link => ({
        x: link.offsetLeft + link.offsetWidth / 2,
        width: link.offsetWidth,
      }));
      const current = slots.current[active];
      if (current && !gesture.current?.dragging) draw(current.x, current.width - 3);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [active]);

  function begin(id: number, index: number, x: number, y: number) {
    const element = nav.current!;
    suppressClick.current = 0;
    gesture.current = { id, index, x, y, left: element.getBoundingClientRect().left + element.clientLeft, dragging: false };
    prepare(tabs[index]!.path);
  }

  function closest(x: number) {
    return slots.current.reduce((nearest, slot, index, all) =>
      Math.abs(slot.x - x) < Math.abs(all[nearest]!.x - x) ? index : nearest, 0);
  }

  function move(id: number, x: number, y: number) {
    const start = gesture.current;
    const positions = slots.current;
    const source = start && positions[start.index];
    if (!start || !source || start.id !== id) return false;
    const delta = x - start.x;
    if (!start.dragging && Math.abs(delta) < Math.max(7, Math.abs(y - start.y))) return false;
    if (!start.dragging) {
      start.dragging = true;
      nav.current!.dataset.dragging = '';
    }
    const target = closest(x - start.left);
    const travel = clamp(source.x + delta, positions[0]!.x, positions.at(-1)!.x);
    const width = positions[target]!.width - 3 + Math.min(Math.abs(delta) * .28, 23);
    draw(travel, width);
    return true;
  }

  function finish(id: number, x: number, y: number, touch: boolean) {
    const start = gesture.current;
    if (!start || start.id !== id) return false;
    gesture.current = undefined;
    delete nav.current!.dataset.dragging;
    const tap = Math.hypot(x - start.x, y - start.y) <= 10;
    if (!start.dragging && (!touch || !tap)) return false;
    const destination = start.dragging ? closest(x - start.left) : start.index;
    suppressClick.current = performance.now() + 450;
    if (destination !== active) void navigate(tabs[destination]!.path, { flushSync: true });
    else {
      const chosen = slots.current[active];
      if (chosen) draw(chosen.x, chosen.width - 3);
    }
    return true;
  }

  function cancel() {
    gesture.current = undefined;
    delete nav.current!.dataset.dragging;
    const current = slots.current[active];
    if (current) draw(current.x, current.width - 3);
  }

  function startTouch(event: TouchEvent<HTMLAnchorElement>, index: number) {
    const point = event.touches.length === 1 ? event.touches[0] : undefined;
    if (point) begin(point.identifier, index, point.clientX, point.clientY);
    else cancel();
  }

  function startPointer(event: PointerEvent<HTMLAnchorElement>, index: number) {
    if (event.pointerType === 'touch' || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    begin(event.pointerId, index, event.clientX, event.clientY);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  return <nav className="nav" aria-label="Основная навигация" ref={nav}
    onContextMenu={event => { if (gesture.current) event.preventDefault(); }}
    onClickCapture={event => {
      if (event.detail === 0 || performance.now() >= suppressClick.current) return;
      suppressClick.current = 0;
      event.preventDefault();
      event.stopPropagation();
    }}>
    <span className="nav-indicator" aria-hidden="true" />
    {tabs.map((tab, index) => <NavLink key={tab.path} to={tab.path} end draggable={false}
      className={tab.path === '/chat' ? 'nav-chat' : undefined}
      onPointerEnter={() => prepare(tab.path)} onFocus={() => prepare(tab.path)}
      onPointerDown={event => startPointer(event, index)}
      onPointerMove={event => { if (event.pointerType !== 'touch') move(event.pointerId, event.clientX, event.clientY); }}
      onPointerUp={event => { if (event.pointerType !== 'touch') finish(event.pointerId, event.clientX, event.clientY, false); }}
      onLostPointerCapture={event => { if (event.pointerType !== 'touch' && gesture.current?.id === event.pointerId) cancel(); }}
      onTouchStart={event => startTouch(event, index)}
      onTouchMove={event => {
        const point = event.touches[0];
        if (point && event.touches.length === 1) move(point.identifier, point.clientX, point.clientY);
      }}
      onTouchEnd={event => {
        const point = event.changedTouches[0];
        // Navigate on touchend even when Safari suppresses its follow-up click during scrolling.
        if (point && !event.touches.length && finish(point.identifier, point.clientX, point.clientY, true) && event.cancelable) {
          event.preventDefault();
        }
      }}
      onTouchCancel={cancel}>
      <Icon name={tab.icon} /><span>{tab.label}</span>
    </NavLink>)}
  </nav>;
}
