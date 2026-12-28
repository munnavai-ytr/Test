import type { Metadata, Viewport } from 'next';
import {
  Bricolage_Grotesque,
  DM_Sans,
  JetBrains_Mono,
  Noto_Sans_Bengali,
} from 'next/font/google';
import './globals.css';

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-dm-sans',
  display: 'swap',
});

const bricolage = Bricolage_Grotesque({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-bricolage',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

const notoBengali = Noto_Sans_Bengali({
  subsets: ['bengali'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-noto-bengali',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Style Video Tester',
  description:
    'Test Lemo-Opuscar video styles with Bengali or English scripts rendered deterministically on a 9:16 canvas.',
  openGraph: {
    title: 'Style Video Tester',
    description:
      'Test Lemo-Opuscar video styles with Bengali or English scripts rendered deterministically on a 9:16 canvas.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Style Video Tester',
    description:
      'Test Lemo-Opuscar video styles with Bengali or English scripts rendered deterministically on a 9:16 canvas.',
  },
};

export const viewport: Viewport = {
  themeColor: '#0B0C0E',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${dmSans.variable} ${bricolage.variable} ${jetbrainsMono.variable} ${notoBengali.variable} dark`}
    >
      <body
        suppressHydrationWarning
        className="bg-[#0B0C0E] text-[#F2F3F5] font-sans antialiased selection:bg-[#E5A93C]/30 selection:text-[#F2F3F5]"
      >
        {children}
      </body>
    </html>
  );
}
