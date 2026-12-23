// Original geometric artwork for AcademicCloud. The surrounding control supplies the accessible name.
import type { ReactNode } from "react";

interface IconProps {
  className?: string;
  size?: number;
}

function Icon({ children, className, size = 18 }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function LibraryIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.1 20.6h19.8M3.7 17.5V5.3h3.8v12.2M10.7 17.5V3.4" />
      <path d="m14 6.2 3.7-1.1 3.4 11.3-3.7 1.1z" />
    </Icon>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="10.1" cy="10.1" r="7.35" />
      <path d="m15.4 15.4 5.9 5.9M6.3 10a4 4 0 0 1 3.6-3.7" />
    </Icon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <line x1="5.4" y1="5.4" x2="18.6" y2="18.6" />
      <line x1="18.6" y1="5.4" x2="5.4" y2="18.6" />
    </Icon>
  );
}

export function PanelRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.4" y="4.1" width="19.2" height="15.8" rx="2.4" />
      <path d="M14.4 4.6v14.8M17.9 9.8v4.4" />
    </Icon>
  );
}

function Tray() {
  return <path d="M2.9 15.9v2.3q0 2.3 2.3 2.3h13.6q2.3 0 2.3-2.3v-2.3" />;
}

export function DownloadIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <Tray />
      <path d="M12 2.9v12.6m-5.1-5 5.1 5 5.1-5" />
    </Icon>
  );
}

export function QuoteIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 5.7h7v6.1q0 5-6.1 6.9l2.7-6.4H3z" />
      <path d="M14 5.7h7v6.1q0 5-6.1 6.9l2.7-6.4H14z" />
    </Icon>
  );
}

export function PendingIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M5.3 3.3h13.4m-13.4 17.4h13.4M7 3.6v3.1c0 5.3 10 5.3 10 10.6v3.1M17 3.6v3.1c0 5.3-10 5.3-10 10.6v3.1" />
      <path d="M10.2 17.5h3.6" />
    </Icon>
  );
}

export function RecycleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.3 6.2h17.4M8.9 6.2l.8-3.3h4.6l.8 3.3M5.3 6.6l1.3 13q.2 1.5 2 1.5h6.8q1.8 0 2-1.5l1.3-13" />
      <path d="m10 10.1.4 7.1m3.6-7.1-.4 7.1" />
    </Icon>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.6 17.8V6.2q0-2 2-2h4.5l3 3h6.6q2 0 2 2v1.2H6l-2.9 8.8" />
      <path d="M2.6 17.6q0 2.2 2.3 2.2h12.4q1.9 0 2.4-1.7l2.2-7.7h-2.1" />
    </Icon>
  );
}

function Sheet() {
  return <path d="M14.2 2.6H6.5q-1.9 0-1.9 1.9v15q0 1.9 1.9 1.9h11q1.9 0 1.9-1.9V7.8zM14.2 3v4.8H19" />;
}

export function FileIcon(props: IconProps) {
  return <Icon {...props}><Sheet /></Icon>;
}

export function PdfIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <Sheet />
      <path d="M8.1 17.4V10h2.5a2.2 2.2 0 0 1 0 4.4H8.1m5.6 2.8h2.2" />
    </Icon>
  );
}

export function ImageIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="2.6" y="3.9" width="18.8" height="16.2" rx="2.7" />
      <circle cx="7.8" cy="8.9" r="1.65" />
      <path d="m3 17.4 4.5-3.8 3.6 2.6 5.7-6.2 4.5 5.4" />
    </Icon>
  );
}

export function TextIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <Sheet />
      <path d="M8.3 11.5h7.4m-7.4 3.1h7.4m-7.4 3.1h4.1" />
    </Icon>
  );
}

export function MoreIcon(props: IconProps) {
  return (
    <Icon {...props}>
      {[4.8, 12, 19.2].map(x => <circle key={x} cx={x} cy="12" r="1.85" fill="currentColor" stroke="none" />)}
    </Icon>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M20.8 12H3.2l7.2-6.9M3.2 12l7.2 6.9" />
    </Icon>
  );
}

export function UploadIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <Tray />
      <path d="M12 15.5V2.9m-5.1 5L12 2.9l5.1 5" />
    </Icon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <line x1="3.8" y1="12" x2="20.2" y2="12" />
      <line x1="12" y1="3.8" x2="12" y2="20.2" />
    </Icon>
  );
}

export function GlobeIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9.45" />
      <ellipse cx="12" cy="12" rx="4.15" ry="9.45" />
      <path d="M3.3 8.8q8.7 1.5 17.4 0m-17.4 6.4q8.7-1.5 17.4 0" />
    </Icon>
  );
}

export function ChatIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M7.1 4h9.8q4.5 0 4.5 4.5v4.7q0 4.5-4.5 4.5h-6.6L5 21.1l.6-3.7q-3-1.1-3-4.2V8.5Q2.6 4 7.1 4z" />
      <path d="M7.2 9h9.6m-9.6 3.7h5.5" />
    </Icon>
  );
}

export function StarIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <polygon
        points="12,2.3 15.1,8.3 21.9,9.4 17,14.2 18.1,21 12,17.8 5.9,21 7,14.2 2.1,9.4 8.9,8.3"
        fill={props.className?.includes("is-active") ? "currentColor" : "none"}
      />
    </Icon>
  );
}

export function CloudIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M7 18.7a4.8 4.8 0 0 1-.6-9.6 6.5 6.5 0 0 1 12.4 1.6 4.1 4.1 0 0 1-1.1 8H7z" />
      <path d="M6.4 9.1q2.4-.3 3.9 1.3" />
    </Icon>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12 2.3v2M4 17.6h16q-2.1-2.6-2.1-7.3a5.9 5.9 0 0 0-11.8 0Q6.1 15 4 17.6zM9.7 20.3q2.3 2.3 4.6 0" />
    </Icon>
  );
}

export function PencilIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m3.2 20.8 1.2-5.9L16.1 3.2q1.3-1.3 2.6 0l2.1 2.1q1.3 1.3 0 2.6L9.1 19.6zM13.6 5.7l4.7 4.7M4.4 14.9l4.7 4.7" />
    </Icon>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.2 5.6q.9 6.8 7 8-6.1 1.2-7 8-.9-6.8-7-8 6.1-1.2 7-8z" />
      <path d="M17.8 2.4v6.8m-3.4-3.4h6.8M19.5 16.9v3.6m-1.8-1.8h3.6" />
    </Icon>
  );
}


export function MenuIcon(props: IconProps) {
  return <Icon {...props}><path d="M4 7h16M4 12h16M4 17h16" /></Icon>;
}

export function SidebarIcon(props: IconProps) {
  return <Icon {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15" /></Icon>;
}

export function ChevronIcon(props: IconProps) {
  return <Icon {...props}><path d="m9 6 6 6-6 6" /></Icon>;
}

export function SettingsIcon(props: IconProps) {
  return <Icon {...props}><path d="M4 7h9M18 7h2M4 17h2M11 17h9" /><circle cx="15.5" cy="7" r="2.5" /><circle cx="8.5" cy="17" r="2.5" /></Icon>;
}

export function ToolsIcon(props: IconProps) {
  return <Icon {...props}><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><path d="M16.75 13.5v6.5M13.5 16.75H20" /></Icon>;
}

export function InboxIcon(props: IconProps) {
  return <Icon {...props}><path d="M4 13.5 6.5 5h11L20 13.5V19H4z" /><path d="M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20" /></Icon>;
}

export function TrashIcon(props: IconProps) {
  return <Icon {...props}><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10 10.5v5.5M14 10.5v5.5" /></Icon>;
}
