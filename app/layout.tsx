import type { Metadata, Viewport } from "next";
import { Geist } from "next/font/google";
import "./globals.css";

const geist = Geist({
  variable: "--font-main",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  // Pages set their own title ("Budget") so tabs, history and the screen
  // reader's page announcement can tell them apart (WCAG 2.4.2).
  title: {
    template: "%s · Bailey Budget",
    default: "Bailey Budget",
  },
  description: "Shared household budget",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Bailey Budget",
  },
  icons: {
    icon: [
      { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: "/icons/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#5b8a00",
  // Without this, every env(safe-area-inset-*) call in the app (the mobile
  // tab bar, the add sheet, this layout's own content padding) silently
  // resolves to 0 — the browser only reports real safe-area insets once the
  // page opts into rendering edge-to-edge under the notch/home indicator.
  viewportFit: "cover",
};

// Applies a saved Light/Dark theme choice (see ThemeToggle in Settings)
// before the page paints — without this, the page would flash the
// system-default theme for a frame and then jump to the saved one, since
// the CSS override keys off a data-theme attribute React doesn't render
// until hydration. Reads localStorage directly rather than through React
// state so it can run synchronously in <head>, before anything else.
const THEME_INIT_SCRIPT = `
try {
  var t = localStorage.getItem("theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geist.variable} h-full antialiased`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
