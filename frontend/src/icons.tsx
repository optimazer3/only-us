import type { ReactNode } from 'react';

const paths = {
  home: <path d="M3.5 10.1 10.1 4.5a3 3 0 0 1 3.8 0l6.6 5.6v8.4a2 2 0 0 1-2 2H15v-5a3 3 0 0 0-6 0v5H5.5a2 2 0 0 1-2-2z" />,
  photo: <>
    <rect x="5.5" y="3.5" width="15" height="16" rx="3" transform="rotate(8 13 12)" />
    <rect x="3" y="5" width="15.5" height="16" rx="3" fill="var(--nav)" />
    <circle cx="7.8" cy="9.8" r="1.5" />
    <path d="m3.3 17 4.4-3.6 3.2 2.8 3.5-4 4.1 4.4" />
  </>,
  heart: <path d="M12 20.5C9.2 18.5 3 14.3 3 8.8A5 5 0 0 1 12 5.9a5 5 0 0 1 9 2.9c0 5.5-6.2 9.7-9 11.7Z" />,
  calendar: <>
    <rect x="3.5" y="5.5" width="17" height="15" rx="3.5" />
    <path d="M8 3.5v4m8-4v4M3.5 10.5h17M8 15h.01M12 15h.01M16 15h.01" strokeWidth="2" />
  </>,
  user: <>
    <circle cx="12" cy="8" r="3.8" />
    <path d="M4.6 20v-1.6a5.8 5.8 0 0 1 5.8-5.8h3.2a5.8 5.8 0 0 1 5.8 5.8V20" />
  </>,
  chevron: <path d="m9 6 6 6-6 6" />,
  check: <path d="m5 12 4 4L19 6" />,
  spark: <path d="M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z" />,
  bell: <path d="M5 10a7 7 0 0 1 14 0c0 4 1 5 2 6H3c1-1 2-2 2-6m7 11a3 3 0 0 0 3-2" />,
  letter: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m4 7 8 6 8-6" /></>,
  comment: <path d="M20 11.5a8 7 0 0 1-8 7 9 9 0 0 1-3-.5L5 20l.7-3.5A6.6 6.6 0 0 1 4 11.5a8 7 0 0 1 16 0Z" />,
  chat: <><path d="M21 11.4a9 7.6 0 0 1-9 7.6 10 10 0 0 1-3.4-.6L4.5 20l.8-3.5A6.8 6.8 0 0 1 3 11.4a9 7.6 0 0 1 18 0Z" /><path d="M8.2 11.5h.02m3.78 0h.02m3.78 0h.02" strokeWidth="2.1" /></>,
  attach: <path d="m8 12.5 5.2-5.3a2.1 2.1 0 0 1 3 3l-6.4 6.4a3.6 3.6 0 0 1-5.1-5.1l7.2-7.2a5.1 5.1 0 0 1 7.2 7.2l-7.2 7.2" />,
  send: <path d="M12 19V5m-6 6 6-6 6 6" />,
  reply: <path d="m9 6-5 5 5 5m-5-5h8a7 7 0 0 1 7 7" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  moon: <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.7 8.7 0 1 0 20 15.5Z" />,
  smile: <><circle cx="12" cy="12" r="9" /><path d="M8 14a4.7 4.7 0 0 0 8 0M9 10h.01M15 10h.01" /></>,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
  return <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">{paths[name]}</svg>;
}
