/* Design system sample pages (B0) — the wired-in surface where the Contract C
   design system can be reached and verified in the real app:
     #/design-system          component & token sample
     #/design-system/shell    desktop workspace shell sample
     #/design-system/shell-m  mobile shell sample
     #/design-system/landing  landing (public gate) sample
   Sample business data is fictional demo data, mirroring the frozen visual
   baseline. Page migrations themselves land in B1–B7. */
import { useEffect, useState, type ReactNode } from 'react';
import './design-system/tokens.css';
import './design-system/design-system.css';
import {
  AppIcon, Avatar, Banner, Breadcrumb, Button, Checkbox, EmptyState, Field,
  FileUpload, FilterChip, IconButton, MenuList, Modal, Pagination, Select, Skeleton,
  Spinner, StatusChip, Tabs, Textarea, TextInput, Toast,
  FIXED_LABELS, RENAMED_TERMS, RETAINED_TERMS,
  ICON_CATALOG, SuzuBlock, SuzuWordmark,
  IconBell, IconBuilding, IconChart, IconChevronDown, IconDownload,
  IconEllipsisVertical, IconFileText, IconGlobe, IconHelp, IconHome, IconList,
  IconMenu, IconMessages, IconPanels, IconPlus, IconPrinter,
  IconSearch, IconSettings, IconTrash, IconUsers,
} from './design-system/index';
import { useLanguage } from './i18n';

type View = 'components' | 'shell' | 'shell-m' | 'landing';

function viewFromHash(): View {
  const h = location.hash;
  if (h.startsWith('#/design-system/shell-m')) return 'shell-m';
  if (h.startsWith('#/design-system/shell')) return 'shell';
  if (h.startsWith('#/design-system/landing')) return 'landing';
  return 'components';
}

const RECORDS = [
  { id: 'r1', name: '田中 健一', status: '商談中', tone: 'info' as const, low: '2,500', high: '3,000', owner: '佐藤 美咲', updated: '12/14' },
  { id: 'r2', name: '佐々木 花', status: '契約済', tone: 'success' as const, low: '3,200', high: '3,800', owner: '鈴木 大輔', updated: '12/14' },
  { id: 'r3', name: '山本 健二', status: '検討中', tone: 'neutral' as const, low: '2,800', high: '3,500', owner: '佐藤 美咲', updated: '12/13' },
  { id: 'r4', name: '中村 愛', status: '商談中', tone: 'info' as const, low: '4,000', high: '4,500', owner: '高橋 由美', updated: '12/13' },
  { id: 'r5', name: '小林 誠', status: '見送り', tone: 'neutral' as const, low: '1,800', high: '2,200', owner: '鈴木 大輔', updated: '12/12' },
  { id: 'r6', name: '加藤 裕子', status: '確認待ち', tone: 'warning' as const, low: '3,000', high: '4,000', owner: '伊藤 翔太', updated: '12/12' },
];

const COLOR_TOKENS: [string, string, string][] = [
  ['brand-primary', '#222522', '品牌字标・主按钮・主要文字'],
  ['brand-yellow', '#EFCA42', '品牌强调・当前工作标记（白名单のみ）'],
  ['primary-hover', '#111310', '主按钮 Hover'],
  ['primary-pressed', '#383D36', '主按钮按下'],
  ['selection-subtle', '#FCF1C2', '已选记录行'],
  ['focus-ring', '#315C85', '键盘/输入焦点'],
  ['control-border', '#777B72', '控件边界'],
  ['background', '#F4F3EE', '工作区底色'],
  ['surface', '#FFFDF9', '内容面'],
  ['input-surface', '#FFFFFF', '输入控件面'],
  ['surface-muted', '#F0EFE9', 'Hover・低强调'],
  ['table-header', '#E6E6DD', '表头'],
  ['divider', '#D5D5CB', '分隔线'],
  ['text-primary', '#222522', '正文'],
  ['text-secondary', '#60645D', '次级文字'],
  ['disabled-background', '#EAEAE4', '禁用底'],
  ['disabled-text', '#777B72', '禁用文字'],
  ['success', '#286744 / #E0EBDD', '成功（文字/背景）'],
  ['info', '#315C85 / #DCE7F7', '信息（文字/背景）'],
  ['warning', '#805400 / #FFF2D6', '警告（文字/背景）'],
  ['danger', '#B42318 / #FCE8E5', '危险（文字/背景）'],
  ['module-blue', '#DCE7F7', '分类：客户・人员'],
  ['module-green', '#E0EBDD', '分类：物件・资产'],
  ['module-purple', '#E7E0F1', '分类：商谈・沟通'],
  ['module-clay', '#F0DCD2', '分类：合同・文件'],
  ['module-neutral', '#E6E6DD', '分类：销售・统计/默认'],
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginTop: 36 }}>
      <h2 className="sb-h2" style={{ paddingBottom: 8, borderBottom: '1px solid var(--sb-structural-line)', marginBottom: 18 }}>{title}</h2>
      {children}
    </section>
  );
}
function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ minWidth: 210 }}>
      <div className="sb-caption" style={{ fontWeight: 600, marginBottom: 8 }}>{label}</div>
      {children}
    </div>
  );
}
const gridStyle = { display: 'flex', flexWrap: 'wrap', gap: '26px 34px', alignItems: 'flex-start' } as const;

function ComponentsView() {
  const { t } = useLanguage();
  const [tab, setTab] = useState('all');
  const [page, setPage] = useState(1);
  const [checked, setChecked] = useState<Record<string, boolean>>({ r2: true });
  const [agree, setAgree] = useState(false);
  const [files, setFiles] = useState<string[]>(['内見写真.jpg']);
  const [modal, setModal] = useState<'none' | 'normal' | 'danger'>('none');
  const [dangerName, setDangerName] = useState('');
  const [dangerCheck, setDangerCheck] = useState(false);
  const selectedCount = Object.values(checked).filter(Boolean).length;

  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '28px 24px 80px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <SuzuBlock size={36} />
        <div>
          <div style={{ fontSize: 20, fontWeight: 700, lineHeight: '28px' }}>{t('dsTitle')}</div>
          <div className="sb-caption">{t('dsSubtitle')}</div>
        </div>
      </div>

      <Section title={t('dsSectionTokens')}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
          {COLOR_TOKENS.map(([name, hex, usage]) => (
            <div key={name} className="sb-card" style={{ padding: 10 }}>
              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                {hex.split(' / ').map((h) => (
                  <span key={h} style={{ flex: 1, height: 34, borderRadius: 4, background: h, border: '1px solid var(--sb-divider)' }} />
                ))}
              </div>
              <div style={{ fontWeight: 600, fontSize: 13 }}>{name}</div>
              <div className="sb-caption sb-num">{hex}</div>
              <div className="sb-caption">{usage}</div>
            </div>
          ))}
        </div>
        <div style={{ display: 'grid', gap: 10, marginTop: 20 }}>
          <div><span className="sb-display">つくる。使う。</span><div className="sb-caption">Display — 56/68・800（移动 36/46）</div></div>
          <div><span className="sb-h1">顧客管理</span><div className="sb-caption">H1 — 28/36・700（页面唯一）</div></div>
          <div><span className="sb-h2">基本情報</span><div className="sb-caption">H2 — 20/28・600</div></div>
          <div><span className="sb-h3">レコードの詳細</span><div className="sb-caption">H3 — 16/24・600</div></div>
          <div><span className="sb-body">業務に合わせてアプリを作る。</span><div className="sb-caption">Body — 14/22・400</div></div>
          <div><span className="sb-label">予算上限（万円）</span>{'　'}<span className="sb-data">3,855.56</span><div className="sb-caption">Label 13/20・500 ／ Data 14/20・等宽数字</div></div>
        </div>
        <div style={{ display: 'grid', gap: 6, marginTop: 18 }}>
          {[4, 8, 12, 16, 20, 24, 32, 40, 48, 64].map((v) => (
            <div key={v} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="sb-caption sb-num" style={{ width: 44 }}>{v}px</span>
              <span style={{ width: v * 2, height: 10, background: 'var(--sb-brand-primary)' }} />
            </div>
          ))}
        </div>
      </Section>

      <Section title={t('dsSectionButtons')}>
        <div style={gridStyle}>
          <Item label="Primary"><Button><IconPlus size={15} /> レコードを追加</Button></Item>
          <Item label="Primary（Hover）"><Button style={{ background: 'var(--sb-primary-hover)' }}>レコードを追加</Button></Item>
          <Item label="Primary（Pressed）"><Button style={{ background: 'var(--sb-primary-pressed)' }}>レコードを追加</Button></Item>
          <Item label="Primary（無効）"><Button disabled>保存</Button></Item>
          <Item label="Secondary"><Button variant="secondary">詳細検索</Button></Item>
          <Item label="Text"><Button variant="text">キャンセル</Button></Item>
          <Item label="Danger（確認用）"><Button variant="danger">削除する</Button></Item>
          <Item label="大型 48px（正門/ログイン）"><Button size="lg">ログイン</Button></Item>
          <Item label="IconButton">
            <span style={{ display: 'inline-flex', gap: 8 }}>
              <IconButton label="設定"><IconSettings size={19} /></IconButton>
              <IconButton label="通知" variant="plain"><IconBell size={20} /></IconButton>
            </span>
          </Item>
        </div>
      </Section>

      <Section title={t('dsSectionForms')}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 22 }}>
          <Field label="顧客名" required htmlFor="ds-f-name">
            <TextInput id="ds-f-name" defaultValue="田中 健一" />
          </Field>
          <Field label="予算上限（万円）" error="予算下限以上の値を入力してください。" htmlFor="ds-f-high">
            <TextInput id="ds-f-high" defaultValue="2,000" error inputMode="numeric" />
          </Field>
          <Field label="担当者" help="メンバーから選択します。" htmlFor="ds-f-owner">
            <Select id="ds-f-owner" defaultValue="sato">
              <option value="sato">佐藤 美咲</option>
              <option value="suzuki">鈴木 大輔</option>
            </Select>
          </Field>
          <Field label="備考" htmlFor="ds-f-note">
            <Textarea id="ds-f-note" rows={3} defaultValue="駅徒歩10分以内を希望。" />
          </Field>
          <Field label="無効な項目" htmlFor="ds-f-dis">
            <TextInput id="ds-f-dis" defaultValue="—" disabled />
          </Field>
          <Field label="読み取り専用" htmlFor="ds-f-ro">
            <TextInput id="ds-f-ro" defaultValue="契約済みのため変更できません" readOnly />
          </Field>
          <div>
            <div className="sb-label" style={{ marginBottom: 6 }}>添付ファイル</div>
            <FileUpload buttonLabel="ファイルを選択" files={files} onFiles={setFiles} />
          </div>
          <div>
            <div className="sb-label" style={{ marginBottom: 6 }}>確認チェック</div>
            <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
              <Checkbox checked={agree} onChange={setAgree} label="内容を確認しました" />
              <span>内容を確認しました</span>
            </label>
          </div>
        </div>
      </Section>

      <Section title={t('dsSectionChips')}>
        <div style={gridStyle}>
          <Item label="StatusChip">
            <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              <StatusChip tone="info">商談中</StatusChip>
              <StatusChip tone="success">契約済</StatusChip>
              <StatusChip tone="warning">確認待ち</StatusChip>
              <StatusChip tone="danger">エラー</StatusChip>
              <StatusChip tone="neutral">未処理</StatusChip>
            </span>
          </Item>
          <Item label="FilterChip">
            <FilterChip onRemove={() => undefined} removeLabel="条件を外す">更新日：今月</FilterChip>
          </Item>
          <Item label="Tabs（当前＝黄色标记）">
            <Tabs label="ビュー" current={tab} onSelect={setTab} items={[
              { id: 'all', label: 'すべての顧客' }, { id: 'neg', label: '商談中' }, { id: 'done', label: '契約済' },
            ]} />
          </Item>
          <Item label="Breadcrumb">
            <Breadcrumb items={[{ label: 'ホーム', onClick: () => undefined }, { label: '営業部', onClick: () => undefined }, { label: '顧客管理' }]} />
          </Item>
          <Item label="Pagination（当前页＝黄色标记）">
            <Pagination page={page} totalPages={3} onChange={setPage} prevLabel="前へ" nextLabel="次へ" />
          </Item>
          <Item label="Avatar / AppIcon">
            <span style={{ display: 'inline-flex', gap: 10, alignItems: 'center' }}>
              <Avatar name="佐藤 美咲" userId="u-sato" />
              <Avatar name="鈴木 大輔" userId="u-suzuki" />
              <AppIcon tone="blue"><IconUsers size={20} /></AppIcon>
              <AppIcon tone="green"><IconBuilding size={20} /></AppIcon>
              <AppIcon tone="purple"><IconMessages size={20} /></AppIcon>
              <AppIcon tone="clay"><IconFileText size={20} /></AppIcon>
            </span>
          </Item>
        </div>
      </Section>

      <Section title={t('dsSectionTable')}>
        <div style={{ overflowX: 'auto' }}>
          <table className="sb-table">
            <thead><tr>
              <th style={{ width: 36 }} aria-label="選択" />
              <th>顧客名</th><th>ステータス</th>
              <th className="sb-cell-num">予算下限（万円）</th><th className="sb-cell-num">予算上限（万円）</th>
              <th>担当者</th><th>更新日</th>
            </tr></thead>
            <tbody>
              {RECORDS.map((r) => (
                <tr key={r.id} className={checked[r.id] ? 'sb-selected' : ''}>
                  <td><Checkbox label={`${r.name}を選択`} checked={!!checked[r.id]}
                    onChange={(next) => setChecked((old) => ({ ...old, [r.id]: next }))} /></td>
                  <td className="sb-cell-title">{r.name}</td>
                  <td><StatusChip tone={r.tone}>{r.status}</StatusChip></td>
                  <td className="sb-cell-num">{r.low}</td>
                  <td className="sb-cell-num">{r.high}</td>
                  <td>{r.owner}</td><td>{r.updated}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="sb-caption" style={{ marginTop: 8 }}>選択中 {selectedCount} 件（選択行は浅黄色＋チェックで示す。色だけに頼らない）</div>
      </Section>

      <Section title={t('dsSectionFeedback')}>
        <div style={{ display: 'grid', gap: 14 }}>
          <Banner tone="warning">公開デモ・架空データ・毎日04:00リセット｜操作制限について</Banner>
          <Banner tone="info">要約はこのスペースの投稿のみを対象に、テナントの AI 設定が指定する提供先で生成されます。</Banner>
          <Banner tone="danger">入力内容を確認してください。</Banner>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <Toast tone="success">保存しました。</Toast>
            <Toast tone="danger">保存に失敗しました。入力内容は保持されています。</Toast>
          </div>
          <div style={{ display: 'flex', gap: 26, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div style={{ minWidth: 240, flex: 1 }}><Skeleton rows={3} /><div className="sb-caption" style={{ marginTop: 6 }}>Skeleton（読み込み中）</div></div>
            <div><Spinner label="読み込み中" /><div className="sb-caption" style={{ marginTop: 6 }}>Spinner</div></div>
            <div>
              <MenuList items={[
                { label: '印刷', icon: <IconPrinter size={18} /> },
                { label: 'CSV エクスポート', icon: <IconDownload size={18} /> },
                { label: 'このレコードを複製', icon: <IconFileText size={18} /> },
                'sep',
                { label: '削除', icon: <IconTrash size={18} />, danger: true },
              ]} />
              <div className="sb-caption" style={{ marginTop: 6 }}>Menu</div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <Button variant="secondary" onClick={() => setModal('normal')}>確認ダイアログを開く</Button>
            <Button variant="secondary" onClick={() => setModal('danger')}>危険な操作ダイアログを開く</Button>
          </div>
        </div>
        <Modal open={modal === 'normal'} title="レコードを複製しますか" closeLabel="閉じる" onClose={() => setModal('none')}
          footer={<><Button variant="text" onClick={() => setModal('none')}>キャンセル</Button><Button onClick={() => setModal('none')}>複製する</Button></>}>
          <p className="sb-body" style={{ margin: 0 }}>このレコードの内容を新しいレコードとして複製します。添付ファイルは複製されません。</p>
        </Modal>
        <Modal open={modal === 'danger'} title="スペースを削除しますか" closeLabel="閉じる" onClose={() => setModal('none')}
          footer={<><Button variant="text" onClick={() => setModal('none')}>キャンセル</Button>
            <Button variant="danger" disabled={!(dangerName === '営業部' && dangerCheck)} onClick={() => setModal('none')}>削除する</Button></>}>
          <div style={{ display: 'grid', gap: 14 }}>
            <Banner tone="danger">この操作は取り消せません。スペース内のアプリとレコードも削除されます。</Banner>
            <Field label="確認のためスペース名「営業部」を入力してください" htmlFor="ds-d-name">
              <TextInput id="ds-d-name" value={dangerName} onChange={(e) => setDangerName(e.target.value)} />
            </Field>
            <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
              <Checkbox checked={dangerCheck} onChange={setDangerCheck} label="削除の影響を理解しました" />
              <span>削除の影響を理解しました</span>
            </label>
          </div>
        </Modal>
      </Section>

      <Section title={t('dsSectionEmpty')}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16 }}>
          <EmptyState kind="not-created" title="まだアプリがありません"
            description="このスペースにはアプリがまだ作成されていません。"
            action={{ label: 'アプリを作成', onClick: () => undefined }} />
          <EmptyState kind="no-results" title="『山田』に一致するレコードがありません"
            description="検索条件を変えて、もう一度お試しください。"
            action={{ label: '検索条件をクリア', onClick: () => undefined }} />
          <EmptyState kind="no-permission" title="この内容を表示する権限がありません"
            description="必要な場合はスペースの管理者にお問い合わせください。" />
          <EmptyState kind="load-failed" title="読み込みに失敗しました"
            description="通信状態を確認して、もう一度お試しください。"
            retryLabel="再試行" onRetry={() => undefined} />
        </div>
        <p className="sb-caption" style={{ marginTop: 10 }}>
          ①未作成の CTA は実際の権限がある場合のみ表示する（D-22）。③無権限には作成入口を出さない。
        </p>
      </Section>

      <Section title={t('dsSectionIcons')}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))', gap: 10 }}>
          {ICON_CATALOG.map(({ name, Icon }) => (
            <div key={name} className="sb-card" style={{ padding: '12px 8px', textAlign: 'center' }}>
              <Icon size={24} />
              <div className="sb-caption" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>{name}</div>
            </div>
          ))}
        </div>
        <p className="sb-caption" style={{ marginTop: 10 }}>24 グリッド・線幅 1.8・丸頭。emoji はアイコンとして使わない。</p>
      </Section>

      <Section title={t('dsSectionTerms')}>
        <h3 className="sb-h3" style={{ marginBottom: 8 }}>言い換え（现行 → 定稿）</h3>
        <div style={{ overflowX: 'auto' }}>
          <table className="sb-table">
            <thead><tr><th>现行</th><th>定稿</th><th>備考</th></tr></thead>
            <tbody>{RENAMED_TERMS.map((e) => (
              <tr key={e.from}><td>{e.from}</td><td className="sb-cell-title">{e.to}</td><td>{e.note ?? ''}</td></tr>
            ))}</tbody>
          </table>
        </div>
        <h3 className="sb-h3" style={{ margin: '18px 0 8px' }}>定稿ラベル・プレースホルダ</h3>
        <div style={{ overflowX: 'auto' }}>
          <table className="sb-table">
            <thead><tr><th>対象</th><th>定稿</th><th>根拠</th></tr></thead>
            <tbody>{FIXED_LABELS.map((e) => (
              <tr key={e.to}><td>{e.from}</td><td className="sb-cell-title">{e.to}</td><td>{e.note ?? ''}</td></tr>
            ))}</tbody>
          </table>
        </div>
        <p className="sb-body" style={{ marginTop: 12 }}>
          変更しない語（kintone 利用者になじみのある語）：{RETAINED_TERMS.join('／')}
        </p>
      </Section>

      <Section title={t('dsSectionBrand')}>
        <div style={gridStyle}>
          <Item label="標準版"><SuzuBlock size={64} /></Item>
          <Item label="横組み（字标）"><SuzuWordmark size={40} /></Item>
          <Item label="反白版（暗い面）">
            <span style={{ display: 'inline-flex', background: 'var(--sb-brand-primary)', padding: 12, borderRadius: 4 }}>
              <SuzuWordmark size={32} reversed />
            </span>
          </Item>
          <Item label="単色印刷版"><SuzuBlock variant="mono" size={64} /></Item>
          <Item label="Favicon（光学校正版・铃点なし）"><SuzuBlock variant="favicon" size={48} /></Item>
          <Item label="最小サイズ 24px"><SuzuBlock size={24} /></Item>
        </div>
        <p className="sb-caption" style={{ marginTop: 10 }}>
          幾何：48u 本体／16u モジュール／右下缺口 8u／铃点 Ø8u（合同 §5.1、x=34u 定稿）。铃点は件数を表さない。
        </p>
      </Section>
    </div>
  );
}

/* ---------- Desktop workspace shell sample (shell metrics land fully in B1;
   this sample proves tokens/components compose into the workspace and is
   the workspace yellow-area measurement surface). ---------- */
function ShellView() {
  const [nav, setNav] = useState('customers');
  const [tab, setTab] = useState('all');
  const [page, setPage] = useState(1);
  const [checked, setChecked] = useState<Record<string, boolean>>({ r2: true });
  const navItem = (id: string, icon: ReactNode, label: string) => (
    <button type="button" className="sb-nav-item" aria-current={nav === id ? 'page' : undefined} onClick={() => setNav(id)}>
      {icon}{label}
    </button>
  );
  return (
    <div className="sb-shell">
      <header className="sb-topbar">
        <SuzuWordmark size={28} />
        <span className="sb-body" style={{ color: 'var(--sb-text-secondary)' }}>ひだまり不動産</span>
        <div style={{ flex: 1, display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: 'min(420px, 40vw)' }}>
            <TextInput placeholder="アプリ・レコード・コメントを検索" aria-label="アプリ・レコード・コメントを検索" />
          </div>
        </div>
        <span style={{ position: 'relative', display: 'inline-flex' }}>
          <IconButton label="通知" variant="plain"><IconBell size={22} /></IconButton>
          <span className="sb-nbadge" style={{ position: 'absolute', top: -2, right: -4 }}>3</span>
        </span>
        <Avatar name="佐藤 美咲" userId="u-sato" size={32} />
      </header>
      <div className="sb-shell-main">
        <aside className="sb-sidebar">
          {navItem('home', <IconHome size={20} />, 'ホーム')}
          {navItem('notice', <IconBell size={20} />, '通知')}
          {navItem('members', <IconUsers size={20} />, 'メンバー')}
          <div className="sb-nav-group">スペース</div>
          {navItem('sales', <IconPanels size={20} />, '営業部')}
          {navItem('admin', <IconPanels size={20} />, '管理部')}
          <div className="sb-nav-group">最近使ったアプリ</div>
          {navItem('customers', <IconUsers size={20} />, '顧客管理')}
          {navItem('props', <IconBuilding size={20} />, '物件')}
          {navItem('deals', <IconMessages size={20} />, '商談')}
          <div className="sb-nav-group">その他</div>
          {navItem('settings', <IconSettings size={20} />, '設定')}
          {navItem('help', <IconHelp size={20} />, 'ヘルプ')}
        </aside>
        <main className="sb-content">
          <div className="sb-breadcrumb-row">
            <Breadcrumb items={[{ label: 'ホーム', onClick: () => setNav('home') }, { label: '営業部', onClick: () => setNav('sales') }, { label: '顧客管理' }]} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <AppIcon tone="blue" size={36}><IconUsers size={20} /></AppIcon>
            <h1 className="sb-h1" style={{ marginRight: 'auto' }}>顧客管理</h1>
            <IconButton label="アプリの通知設定"><IconBell size={20} /></IconButton>
            <Button><IconPlus size={15} /> レコードを追加</Button>
          </div>
          <div style={{ marginTop: 14, borderBottom: '1px solid var(--sb-structural-line)', paddingBottom: 6 }}>
            <Tabs label="ビュー" current={tab} onSelect={setTab} items={[
              { id: 'all', label: 'すべての顧客' }, { id: 'neg', label: '商談中' },
              { id: 'done', label: '契約済' }, { id: 'new', label: '今月の新規' },
            ]} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>
            <span className="sb-label">18件</span>
            <FilterChip onRemove={() => undefined} removeLabel="条件を外す">更新日：今月</FilterChip>
            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 14, alignItems: 'center' }}>
              <span className="sb-body"><IconList size={16} /> 表 / カード</span>
              <span className="sb-body" style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}><IconEllipsisVertical size={16} /> その他</span>
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ width: 300, maxWidth: '100%' }}><TextInput placeholder="キーワードで検索" aria-label="キーワードで検索" /></div>
            <Button variant="secondary">検索</Button>
            <Button variant="text">詳細検索 <IconChevronDown size={15} /></Button>
          </div>
          <p className="sb-caption" style={{ marginTop: 12, fontSize: 13 }}>
            予算上限（万円）　合計 <span className="sb-num">69,400</span>　平均 <span className="sb-num">3,855.56</span>
          </p>
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="sb-table">
              <thead><tr>
                <th style={{ width: 36 }} aria-label="選択" />
                <th>顧客名</th><th>ステータス</th>
                <th className="sb-cell-num">予算下限（万円）</th><th className="sb-cell-num">予算上限（万円）</th>
                <th>担当者</th><th>更新日</th>
              </tr></thead>
              <tbody>
                {RECORDS.map((r) => (
                  <tr key={r.id} className={checked[r.id] ? 'sb-selected' : ''}>
                    <td><Checkbox label={`${r.name}を選択`} checked={!!checked[r.id]}
                      onChange={(next) => setChecked((old) => ({ ...old, [r.id]: next }))} /></td>
                    <td className="sb-cell-title">{r.name}</td>
                    <td><StatusChip tone={r.tone}>{r.status}</StatusChip></td>
                    <td className="sb-cell-num">{r.low}</td>
                    <td className="sb-cell-num">{r.high}</td>
                    <td>{r.owner}</td><td>{r.updated}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', marginTop: 14 }}>
            <span className="sb-caption">1〜6件 / 18件</span>
            <span style={{ marginLeft: 'auto' }}>
              <Pagination page={page} totalPages={3} onChange={setPage} prevLabel="前へ" nextLabel="次へ" />
            </span>
          </div>
        </main>
      </div>
    </div>
  );
}

/* ---------- Mobile shell sample (R3 §1.3 / Contract C C-P07) ---------- */
function ShellMobileView() {
  const [tab, setTab] = useState('spaces');
  const tabs = [
    { id: 'home', label: 'ホーム', icon: <IconHome size={22} /> },
    { id: 'spaces', label: 'スペース', icon: <IconPanels size={22} /> },
    { id: 'notice', label: '通知', icon: <IconBell size={22} />, badge: 3 },
    { id: 'menu', label: 'メニュー', icon: <IconMenu size={22} /> },
  ];
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '24px 12px 60px' }}>
      <div style={{ width: 390, maxWidth: '100%', height: 844, maxHeight: 'calc(100dvh - 120px)', display: 'flex', flexDirection: 'column', background: 'var(--sb-background)', border: '1px solid var(--sb-divider)', borderRadius: 8, overflow: 'hidden' }}>
        <header className="sb-mobile-topbar">
          <SuzuWordmark size={24} />
          <IconButton label="検索" variant="plain"><IconSearch size={22} /></IconButton>
        </header>
        <main style={{ flex: 1, overflow: 'auto', padding: '0 16px 20px' }}>
          <div className="sb-breadcrumb-row">
            <Breadcrumb items={[{ label: 'ホーム', onClick: () => undefined }, { label: '営業部', onClick: () => undefined }, { label: '顧客管理' }]} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <AppIcon tone="blue" size={32}><IconUsers size={18} /></AppIcon>
            <h1 className="sb-h1" style={{ marginRight: 'auto' }}>顧客管理</h1>
            <Button><IconPlus size={15} /> 追加</Button>
            <IconButton label="その他"><IconEllipsisVertical size={20} /></IconButton>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}>
            <span className="sb-label">18件</span>
            <FilterChip onRemove={() => undefined} removeLabel="条件を外す">更新日：今月</FilterChip>
          </div>
          <div style={{ display: 'grid', gap: 8, marginTop: 14 }}>
            {RECORDS.slice(0, 3).map((r) => (
              <div key={r.id} className="sb-summary-card">
                <div className="sb-summary-row">
                  <span style={{ fontWeight: 600 }}>{r.name}</span>
                  <StatusChip tone={r.tone}>{r.status}</StatusChip>
                </div>
                <div className="sb-summary-row"><span className="sb-k">予算下限（万円）</span><span className="sb-num">{r.low}</span></div>
                <div className="sb-summary-row"><span className="sb-k">予算上限（万円）</span><span className="sb-num">{r.high}</span></div>
                <div className="sb-caption" style={{ textAlign: 'right' }}>担当：{r.owner} · {r.updated}更新</div>
              </div>
            ))}
          </div>
        </main>
        <nav className="sb-bottombar" aria-label="メインナビゲーション">
          {tabs.map((item) => (
            <button key={item.id} type="button" className="sb-bottombar-item"
              aria-current={tab === item.id ? 'page' : undefined} onClick={() => setTab(item.id)}>
              <span className="sb-bottombar-icon" style={{ position: 'relative' }}>
                {item.icon}
                {item.badge ? <span className="sb-nbadge" style={{ position: 'absolute', top: -6, right: -10 }}>{item.badge}</span> : null}
              </span>
              {item.label}
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}

/* ---------- Landing sample (Contract C C-P01; page itself lands in B2) ---------- */
function LandingView() {
  const { t } = useLanguage();
  return (
    <div style={{ background: 'var(--sb-background)', minHeight: '100dvh' }}>
      <header style={{ height: 64, display: 'flex', alignItems: 'center', padding: '0 24px', borderBottom: '1px solid var(--sb-structural-line)', maxWidth: 1280, margin: '0 auto' }}>
        <SuzuWordmark size={32} />
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 18, alignItems: 'center' }}>
          <span className="sb-body" style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}><IconGlobe size={16} /> 日本語 <IconChevronDown size={14} /></span>
          <Button variant="text">ログイン →</Button>
        </span>
      </header>
      <main style={{ maxWidth: 1280, margin: '0 auto', padding: '64px 24px 0' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 40, alignItems: 'start' }}>
          <div>
            <div className="sb-caption" style={{ letterSpacing: '0.18em', fontWeight: 600, marginBottom: 18 }}>THE BUSINESS BUILDER</div>
            <h1 className="sb-display">
              つくる。<br />使う。<br />
              <span style={{ background: 'var(--sb-brand-yellow)', padding: '0 8px', boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' }}>仕事が変わる。</span>
            </h1>
            <p className="sb-body" style={{ marginTop: 22, color: 'var(--sb-text-secondary)' }}>
              業務に合わせてアプリを作る。<br />自分たちの仕事に、自分たちの仕組みを。
            </p>
            <div style={{ marginTop: 28 }}>
              <Button size="lg">ログイン →</Button>
            </div>
          </div>
          <div className="sb-card" style={{ boxShadow: 'var(--sb-shadow-hero)', padding: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <AppIcon tone="blue" size={30}><IconUsers size={17} /></AppIcon>
              <span className="sb-h3">顧客管理</span>
            </div>
            <table className="sb-table">
              <thead><tr><th>顧客名</th><th>ステータス</th><th className="sb-cell-num">予算上限</th></tr></thead>
              <tbody>
                {RECORDS.slice(0, 3).map((r) => (
                  <tr key={r.id}>
                    <td className="sb-cell-title">{r.name}</td>
                    <td><StatusChip tone={r.tone}>{r.status}</StatusChip></td>
                    <td className="sb-cell-num">{r.high}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
              <AppIcon tone="blue"><IconUsers size={19} /></AppIcon>
              <AppIcon tone="green"><IconBuilding size={19} /></AppIcon>
              <AppIcon tone="purple"><IconMessages size={19} /></AppIcon>
              <AppIcon tone="clay"><IconFileText size={19} /></AppIcon>
              <AppIcon tone="neutral"><IconChart size={19} /></AppIcon>
            </div>
          </div>
        </div>
        <hr style={{ border: 'none', borderTop: '1px solid var(--sb-structural-line)', margin: '56px 0 0' }} />
        <section style={{ padding: '36px 0 8px', display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ flex: '1 1 320px' }}>
            <h2 className="sb-h2">公開デモで試す</h2>
            <p className="sb-body" style={{ marginTop: 8, color: 'var(--sb-text-secondary)' }}>
              架空の業務データで、アプリの操作を体験できます。試せる内容：顧客管理・物件・商談・契約・売上の5アプリ。
              制限：架空データ・テキスト項目は読み取り専用・毎日04:00にリセットされます。
            </p>
          </div>
          <div style={{ display: 'grid', gap: 8, justifyItems: 'end' }}>
            <Button variant="secondary" size="lg">デモを体験する →</Button>
            <div style={{ border: '1.5px dashed var(--sb-control-border)', borderRadius: 4, padding: '8px 12px', minWidth: 260 }}>
              <span className="sb-caption">{t('dsVerifyNote')}</span>
            </div>
          </div>
        </section>
        <hr style={{ border: 'none', borderTop: '1px solid var(--sb-divider)', margin: '28px 0 0' }} />
        <section style={{ padding: '24px 0 64px', display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="sb-body">正式利用・導入のご相談はこちら</span>
          <Button variant="text">お問い合わせ →</Button>
        </section>
      </main>
    </div>
  );
}

export function DesignSystemShowcase() {
  const { t } = useLanguage();
  const [view, setView] = useState<View>(() => viewFromHash());
  useEffect(() => {
    const onHash = () => setView(viewFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const go = (next: View) => {
    location.hash = next === 'components' ? '#/design-system' : `#/design-system/${next}`;
  };
  return (
    <div className="sb-root">
      <nav aria-label={t('dsTitle')} style={{
        display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap',
        padding: '10px 16px', background: 'var(--sb-surface)', borderBottom: '1px solid var(--sb-divider)',
        position: 'sticky', top: 0, zIndex: 50,
      }}>
        <SuzuBlock size={24} />
        <strong style={{ marginRight: 10 }}>{t('dsTitle')}</strong>
        {([
          ['components', t('dsNavComponents')], ['shell', t('dsNavShell')],
          ['shell-m', t('dsNavShellMobile')], ['landing', t('dsNavLanding')],
        ] as [View, string][]).map(([id, label]) => (
          <Button key={id} variant={view === id ? 'primary' : 'text'} onClick={() => go(id)}>{label}</Button>
        ))}
      </nav>
      {view === 'components' && <ComponentsView />}
      {view === 'shell' && <ShellView />}
      {view === 'shell-m' && <ShellMobileView />}
      {view === 'landing' && <LandingView />}
    </div>
  );
}
