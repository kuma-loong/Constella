import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock3,
  ChevronDown,
  Cpu,
  Database,
  Gauge,
  LineChart,
  ListTree,
  Maximize2,
  Monitor,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Search,
  Server,
  Sun,
  Table2,
  Thermometer,
  Users,
  X,
  Zap,
  createElement,
  type IconNode,
} from "lucide";
import { h } from "preact";

const icons: Record<string, IconNode> = {
  "activity": Activity,
  "alert-triangle": AlertTriangle,
  "bar-chart-3": BarChart3,
  "clock-3": Clock3,
  "chevron-down": ChevronDown,
  "cpu": Cpu,
  "database": Database,
  "gauge": Gauge,
  "line-chart": LineChart,
  "list-tree": ListTree,
  "maximize-2": Maximize2,
  "monitor": Monitor,
  "moon": Moon,
  "pause": Pause,
  "play": Play,
  "refresh-cw": RefreshCw,
  "search": Search,
  "server": Server,
  "sun": Sun,
  "table-2": Table2,
  "thermometer": Thermometer,
  "users": Users,
  "x": X,
  "zap": Zap,
};

export function Icon({ name }: { name: string }) {
  const icon = icons[name];
  if (!icon) return null;
  const [tag, attrs, children] = icon;
  return h(tag, { ...attrs, class: `lucide lucide-${name}`, "aria-hidden": "true", focusable: "false" },
    children?.map(([child, props]) => h(child, props)));
}

// The analytics panels generate HTML fragments. Only upgrade new placeholders.
export function renderAnalyticsIcons() {
  for (const element of document.querySelectorAll<HTMLElement>("i[data-lucide]")) {
    const name = element.dataset.lucide || "";
    if (!icons[name]) continue;
    const svg = createElement(icons[name]);
    svg.setAttribute("class", `lucide lucide-${name}`);
    svg.setAttribute("data-lucide", name);
    svg.setAttribute("aria-hidden", "true");
    element.replaceWith(svg);
  }
}
