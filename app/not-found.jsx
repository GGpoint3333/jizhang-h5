import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="wrap">
      <section className="panel">
        <h1>工程记账 H5</h1>
        <p>这个页面不存在，可能已移动或链接有误。</p>
        <Link className="btn-primary" href="/">返回首页</Link>
      </section>
    </main>
  );
}
