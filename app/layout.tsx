import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Shift Digest",
  description: "自分専用の X トレンドまとめ",
  // 検索エンジン向けの指定にすぎず、アクセス制御ではない（アクセス制御は CloudFront の認証で行う）
  robots: { index: false, follow: false },
  referrer: "strict-origin-when-cross-origin",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ja">
      <body>
        <header className="site-header">
          <div className="wrap">
            <Link href="/" className="site-title">
              Shift Digest
            </Link>
            <nav className="site-nav">
              <Link href="/">今日</Link>
              <Link href="/?view=archive">日別</Link>
              <Link href="/?view=saved">保存</Link>
              <Link href="/?view=status">取得状態</Link>
            </nav>
          </div>
        </header>
        <main className="wrap">{children}</main>
        <footer className="site-footer wrap">
          <p>
            X のトレンドと代表的な公開投稿を X API で取得して表示しています（自分専用）。まとめ・関連度は AI がトレンド名と代表投稿から作ったもので、不正確な場合があります。投稿は X でご覧ください。
          </p>
        </footer>
      </body>
    </html>
  );
}
