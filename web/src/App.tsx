import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import type { CSSProperties, ReactNode, SyntheticEvent } from 'react';
import {
  deleteAudio,
  deleteLocalNote,
  getAudio,
  getLocalNote,
  listLocalNotes,
  saveAudio,
  saveLocalNote,
} from './local';
import type { LocalNote } from './local';
import { useAuth } from './auth';
import { LoginScreen, AuthSplash } from './Login';
import UsersAdmin from './UsersAdmin';
import { supabase } from './supabase';
import './App.css';

// S2 (fila 3): "Cambiar servidor" persiste un override en localStorage con
// prioridad sobre el valor de build; se vuelve a leer en cada carga de página.
function readApiOverride(): string | null {
  try {
    return localStorage.getItem('lecmap_api_url');
  } catch {
    return null;
  }
}

function writeApiOverride(url: string | null): void {
  try {
    if (url === null) localStorage.removeItem('lecmap_api_url');
    else localStorage.setItem('lecmap_api_url', url);
  } catch {
    // sin storage (modo privado): la sesión de settings se cierra igual
  }
}

const API = readApiOverride() || import.meta.env.VITE_API_URL || 'http://localhost:3001';

/** Obtiene el access token de Supabase para las llamadas al backend. */
async function getAccessToken(): Promise<string> {
  if (!supabase) return '';
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? '';
}

function withAuth(token: string, headers?: HeadersInit): Headers {
  const h = new Headers(headers);
  if (token) h.set('Authorization', `Bearer ${token}`);
  return h;
}

async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getAccessToken();
  return fetch(`${API}${path}`, { ...init, headers: withAuth(token, init.headers) });
}

type Segment = { start: number; end: number; speaker: string; text: string };
type MindBranch = { label: string; detail?: string; points: string[]; branches: MindBranch[] };
type MindTopic = { title: string; branches: MindBranch[] };
type MindItem = { name: string; values: string[] };
type MindStep = { label: string; detail?: string; points: string[] };
type MindEvent = { date?: string; label: string; detail?: string; points: string[] };
type MindTerm = { term: string; definition: string; points: string[] };
type MindCause = { label: string; detail?: string; effects: string[] };
type MindProblem = { label: string; detail?: string; solutions: string[] };
type MindLayout =
  | 'topics'
  | 'comparison'
  | 'steps'
  | 'timeline'
  | 'glossary'
  | 'cause'
  | 'solution';
type MindData = {
  title: string;
  layout: MindLayout;
  topics: MindTopic[];
  dimensions: string[];
  items: MindItem[];
  steps: MindStep[];
  events: MindEvent[];
  terms: MindTerm[];
  causes: MindCause[];
  problems: MindProblem[];
};

// Documento v2: un mindmap puede traer varias secciones (un layout por tema
// central). El formato viejo single-layout se normaliza como una sola sección.
type MindDocument = { title: string; sections: MindData[] };

const ALL_LAYOUTS: MindLayout[] = [
  'topics', 'comparison', 'steps', 'timeline', 'glossary', 'cause', 'solution',
];
type Recording = {
  id: string; title: string; status: string; error?: string;
  audioPath?: string | null; transcript: Segment[]; summary: string | null; mindmap: unknown;
  createdAt?: string;
};

type NoteView = Recording & {
  localId?: string;
  serverId?: string;
  hasLocalAudio: boolean;
  hasServerAudio: boolean;
};

function fmtTimestamp(s: number) {
  const total = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
}

// JSON crudo que llega del servidor: cualquier campo puede venir ausente o con
// un tipo inesperado, por eso todo se declara `unknown` y se estrecha en uso.
type RawBranch = {
  label?: unknown; detail?: unknown; points?: unknown;
  branches?: unknown; children?: unknown;
};
type RawTopic = { title?: unknown; label?: unknown; branches?: unknown };
type RawNode = { id?: unknown; label?: unknown; detail?: unknown; parent?: unknown };
type RawItem = { name?: unknown; label?: unknown; values?: unknown };
type RawStep = { label?: unknown; detail?: unknown; points?: unknown };
type RawEvent = { date?: unknown; label?: unknown; title?: unknown; detail?: unknown; points?: unknown };
type RawTerm = { term?: unknown; label?: unknown; name?: unknown; definition?: unknown; detail?: unknown; points?: unknown };
type RawCause = { label?: unknown; cause?: unknown; detail?: unknown; effects?: unknown; points?: unknown };
type RawProblem = { label?: unknown; problem?: unknown; detail?: unknown; solutions?: unknown; points?: unknown };
type RawMindmap = {
  title?: unknown; layout?: unknown; root?: unknown; sections?: unknown;
  topics?: unknown; branches?: unknown; nodes?: unknown; children?: unknown;
  dimensions?: unknown; items?: unknown; steps?: unknown; events?: unknown;
  terms?: unknown; causes?: unknown; problems?: unknown;
};
type TopicNode = { id: string; label: string; detail?: string; parent: string | null };

/** Narrower de array: devuelve `[]` cuando el valor no es un array. */
function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Mensaje legible de cualquier valor lanzado (Error, DOMException o string). */
function errText(e: unknown, fallback = 'Error'): string {
  const m = (e as { message?: unknown } | null)?.message;
  if (typeof m === 'string' && m) return m;
  if (typeof e === 'string' && e) return e;
  return fallback;
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

function asBranches(list: unknown, depth = 0): MindBranch[] {
  if (depth > 4) return [];
  return arr<RawBranch>(list)
    .map((b) => ({
      label: str(b?.label),
      detail: b?.detail ? String(b.detail) : undefined,
      points: strList(b?.points),
      branches: asBranches(b?.branches ?? b?.children, depth + 1),
    }))
    .filter((b) => b.label);
}

function buildTopics(mm: RawMindmap, fallbackTitle: string): MindTopic[] {
  const mmTopics = arr<RawTopic>(mm.topics);
  if (mmTopics.length > 0) {
    const topics = mmTopics
      .map((t, i) => {
        const branches = asBranches(t?.branches);
        const title = str(t?.title ?? t?.label) || branches[0]?.label || `Tema ${i + 1}`;
        return { title, branches };
      })
      .filter((t) => t.branches.length > 0);
    if (topics.length > 0) return topics;
  }

  if (Array.isArray(mm.branches)) {
    const branches = asBranches(mm.branches);
    if (branches.length > 0) return [{ title: fallbackTitle || branches[0].label, branches }];
  }

  const mmNodes = arr<RawNode>(mm.nodes);
  if (mmNodes.length > 0) {
    const nodes: TopicNode[] = mmNodes
      .map((n, i) => ({
        id: str(n?.id) || `n${i + 1}`,
        label: str(n?.label),
        detail: n?.detail ? String(n.detail) : undefined,
        parent: n?.parent ? String(n.parent) : null,
      }))
      .filter((n) => n.label);

    const ids = new Set(nodes.map((n) => n.id));
    const childrenOf = new Map<string | null, TopicNode[]>();
    for (const n of nodes) {
      const parent = n.parent && ids.has(n.parent) && n.parent !== n.id ? n.parent : null;
      const arr2 = childrenOf.get(parent) || [];
      arr2.push(n);
      childrenOf.set(parent, arr2);
    }

    const toBranch = (n: TopicNode): MindBranch => ({
      label: n.label,
      detail: n.detail,
      points: [],
      branches: (childrenOf.get(n.id) || []).map(toBranch),
    });

    const roots = childrenOf.get(null) || [];
    const rootKids = roots.length === 1 ? childrenOf.get(roots[0].id) || [] : [];
    const baseTitle = fallbackTitle || String(roots[0]?.label || 'Mapa de ideas');

    if (roots.length === 1 && rootKids.length >= 2) {
      return [{ title: baseTitle, branches: rootKids.map(toBranch) }];
    }
    if (roots.length === 1 && nodes.length > 2) {
      return [{
        title: baseTitle,
        branches: nodes.map((n) => ({ label: n.label, detail: n.detail, points: [], branches: [] })),
      }];
    }
    return [{ title: baseTitle, branches: roots.map(toBranch) }];
  }

  const rootLabel = mm.root || mm.title;
  if (!rootLabel && !mm.children) return [];
  const title = String(rootLabel || 'Mapa de ideas');
  return [{
    title,
    branches: arr<unknown>(mm.children)
      .map((c) => {
        const raw = typeof c === 'object' && c !== null ? (c as RawBranch) : undefined;
        return {
          label: str(typeof c === 'string' ? c : raw?.label),
          detail: raw?.detail ? String(raw.detail) : undefined,
          points: [],
          branches: [],
        };
      })
      .filter((b) => b.label),
  }];
}

function emptyData(layout: MindLayout, title: string): MindData {
  return {
    title: title || 'Mapa de ideas',
    layout,
    topics: [],
    dimensions: [],
    items: [],
    steps: [],
    events: [],
    terms: [],
    causes: [],
    problems: [],
  };
}

function buildComparison(mm: RawMindmap, title: string): MindData | null {
  const dimensions = strList(mm.dimensions);
  const items: MindItem[] = arr<RawItem>(mm.items)
    .map((it) => ({
      name: str(it?.name ?? it?.label),
      values: arr<unknown>(it?.values).map((v) => String(v)),
    }))
    .filter((it) => it.name);
  return items.length > 0 ? { ...emptyData('comparison', title), dimensions, items } : null;
}

function buildSteps(mm: RawMindmap, title: string): MindData | null {
  const steps: MindStep[] = arr<RawStep>(mm.steps)
    .map((s) => ({
      label: str(s?.label),
      detail: s?.detail ? String(s.detail) : undefined,
      points: strList(s?.points),
    }))
    .filter((s) => s.label);
  return steps.length > 0 ? { ...emptyData('steps', title), steps } : null;
}

function buildTimeline(mm: RawMindmap, title: string): MindData | null {
  const events: MindEvent[] = arr<RawEvent>(mm.events)
    .map((e) => ({
      date: e?.date ? String(e.date) : undefined,
      label: str(e?.label ?? e?.title),
      detail: e?.detail ? String(e.detail) : undefined,
      points: strList(e?.points),
    }))
    .filter((e) => e.label);
  return events.length > 0 ? { ...emptyData('timeline', title), events } : null;
}

function buildGlossary(mm: RawMindmap, title: string): MindData | null {
  const terms: MindTerm[] = arr<RawTerm>(mm.terms)
    .map((t) => ({
      term: str(t?.term ?? t?.label ?? t?.name),
      definition: str(t?.definition ?? t?.detail),
      points: strList(t?.points),
    }))
    .filter((t) => t.term && t.definition);
  return terms.length > 0 ? { ...emptyData('glossary', title), terms } : null;
}

function buildCause(mm: RawMindmap, title: string): MindData | null {
  const causes: MindCause[] = arr<RawCause>(mm.causes)
    .map((c) => ({
      label: str(c?.label ?? c?.cause),
      detail: c?.detail ? String(c.detail) : undefined,
      effects: strList(c?.effects ?? c?.points),
    }))
    .filter((c) => c.label);
  return causes.length > 0 ? { ...emptyData('cause', title), causes } : null;
}

function buildSolution(mm: RawMindmap, title: string): MindData | null {
  const problems: MindProblem[] = arr<RawProblem>(mm.problems)
    .map((p) => ({
      label: str(p?.label ?? p?.problem),
      detail: p?.detail ? String(p.detail) : undefined,
      solutions: strList(p?.solutions ?? p?.points),
    }))
    .filter((p) => p.label);
  return problems.length > 0 ? { ...emptyData('solution', title), problems } : null;
}

// Normaliza un objeto con layout elegido por la IA. Si el layout pedido no trae
// datos, prueba los demás y, como último recurso, cae al mapa de temas.
function normalizeSection(raw: RawMindmap): MindData | null {
  const title = str(raw.title);
  const layout = str(raw.layout);
  const requested: MindLayout = (ALL_LAYOUTS as string[]).includes(layout)
    ? (layout as MindLayout)
    : 'topics';

  const builders: Record<MindLayout, () => MindData | null> = {
    topics: () => {
      const topics = buildTopics(raw, title);
      return topics.length > 0
        ? { ...emptyData('topics', title || topics[0].title), topics }
        : null;
    },
    comparison: () => buildComparison(raw, title),
    steps: () => buildSteps(raw, title),
    timeline: () => buildTimeline(raw, title),
    glossary: () => buildGlossary(raw, title),
    cause: () => buildCause(raw, title),
    solution: () => buildSolution(raw, title),
  };

  const order = [requested, ...ALL_LAYOUTS.filter((l) => l !== requested)];
  for (const layout of order) {
    const data = builders[layout]();
    if (data) return data;
  }
  return null;
}

// Formato v2: { title, sections: [{ title, layout, ...payload }] } — un layout
// por tema central. Formato viejo single-layout se envuelve como una sección.
export function normalizeMindmap(mm: unknown): MindDocument | null {
  if (!mm || typeof mm !== 'object') return null;
  const raw = mm as RawMindmap;
  if (Array.isArray(raw.sections)) {
    const title = str(raw.title);
    const sections = arr<unknown>(raw.sections)
      .map((s) => (s && typeof s === 'object' ? normalizeSection(s as RawMindmap) : null))
      .filter((s): s is MindData => s !== null);
    if (sections.length === 0) return null;
    return { title: title || sections[0].title, sections };
  }
  const data = normalizeSection(raw);
  return data ? { title: data.title, sections: [data] } : null;
}

const BRANCH_COLORS = ['#38bdf8', '#818cf8', '#34d399', '#fbbf24', '#f472b6', '#22d3ee'];

function BranchCard({ b, index }: { b: MindBranch; index: number }) {
  const color = BRANCH_COLORS[index % BRANCH_COLORS.length];
  return (
    <div className="mm-branch" style={{ '--branch': color } as CSSProperties}>
      <div className="mm-branch-head">
        <span className="mm-branch-num">{index + 1}</span>
        <span className="mm-branch-label">{b.label}</span>
      </div>
      {b.detail && <p className="mm-branch-detail">{b.detail}</p>}
      {b.points.length > 0 && (
        <ul className="mm-points">
          {b.points.map((p, j) => <li key={j}>{p}</li>)}
        </ul>
      )}
      {b.branches.length > 0 && (
        <div className="mm-sub">
          {b.branches.map((sub, k) => <BranchCard key={k} b={sub} index={index + k + 1} />)}
        </div>
      )}
    </div>
  );
}

function TopicsView({ data }: { data: MindData }) {
  return (
    <div className="mm-topics">
      {data.topics.length > 1 && (
        <div className="mm-overall">
          <span>{data.title}</span>
          <span className="mm-overall-count">{data.topics.length} temas centrales</span>
        </div>
      )}

      {data.topics.map((topic, ti) => {
        const stacked = topic.branches.length <= 6;
        return (
          <section className="mm-topic" key={`${topic.title}-${ti}`}>
            {stacked ? (
              <div className="mm-tree">
                <div className="mm-root">
                  <span className="mm-root-kicker">Tema central</span>
                  <span className="mm-root-title">{topic.title}</span>
                </div>
                <div className="mm-link" aria-hidden="true" />
                <div className="mm-branch-col">
                  {topic.branches.map((b, i) => <BranchCard key={i} b={b} index={i} />)}
                </div>
              </div>
            ) : (
              <>
                <div className="mm-root mm-root-center">
                  <span className="mm-root-kicker">Tema central</span>
                  <span className="mm-root-title">{topic.title}</span>
                </div>
                <div className="mm-stem" aria-hidden="true" />
                <div className="mm-branch-grid">
                  {topic.branches.map((b, i) => <BranchCard key={i} b={b} index={i} />)}
                </div>
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

function ComparisonView({ data }: { data: MindData }) {
  const maxValues = data.items.reduce((m, it) => Math.max(m, it.values.length), 0);
  const headers = data.dimensions.length > 0
    ? data.dimensions
    : Array.from({ length: maxValues }, (_, i) => `Aspecto ${i + 1}`);

  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.items.length} elementos · comparación</span>
      </div>
      <div className="mm-compare-wrap">
        <table className="mm-compare">
          <thead>
            <tr>
              {headers.map((h, i) => <th key={i}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.items.map((it, r) => (
              <tr key={r}>
                <th scope="row">{it.name}</th>
                {headers.map((_, c) => <td key={c}>{it.values[c] ?? ''}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function StepsView({ data }: { data: MindData }) {
  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.steps.length} pasos</span>
      </div>
      <ol className="mm-steps">
        {data.steps.map((s, i) => (
          <li
            className="mm-step"
            key={i}
            style={{ '--branch': BRANCH_COLORS[i % BRANCH_COLORS.length] } as CSSProperties}
          >
            <span className="mm-step-num">{i + 1}</span>
            <div className="mm-step-body">
              <div className="mm-step-label">{s.label}</div>
              {s.detail && <p className="mm-branch-detail">{s.detail}</p>}
              {s.points.length > 0 && (
                <ul className="mm-points">
                  {s.points.map((p, j) => <li key={j}>{p}</li>)}
                </ul>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

function TimelineView({ data }: { data: MindData }) {
  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.events.length} momentos</span>
      </div>
      <ol className="mm-timeline">
        {data.events.map((e, i) => (
          <li
            className="mm-tl"
            key={i}
            style={{ '--branch': BRANCH_COLORS[i % BRANCH_COLORS.length] } as CSSProperties}
          >
            <div className="mm-tl-marker">
              {e.date
                ? <span className="mm-tl-date">{e.date}</span>
                : <span className="mm-tl-num">{i + 1}</span>}
            </div>
            <div className="mm-tl-body">
              <div className="mm-tl-title">{e.label}</div>
              {e.detail && <p className="mm-branch-detail">{e.detail}</p>}
              {e.points.length > 0 && (
                <ul className="mm-points">
                  {e.points.map((p, j) => <li key={j}>{p}</li>)}
                </ul>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

function GlossaryView({ data }: { data: MindData }) {
  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.terms.length} términos</span>
      </div>
      <div className="mm-glossary">
        {data.terms.map((t, i) => (
          <div
            className="mm-term"
            key={i}
            style={{ '--branch': BRANCH_COLORS[i % BRANCH_COLORS.length] } as CSSProperties}
          >
            <div className="mm-term-name">{t.term}</div>
            <p className="mm-term-def">{t.definition}</p>
            {t.points.length > 0 && (
              <ul className="mm-points">
                {t.points.map((p, j) => <li key={j}>{p}</li>)}
              </ul>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

function CauseView({ data }: { data: MindData }) {
  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.causes.length} causas</span>
      </div>
      <ul className="mm-causes">
        {data.causes.map((c, i) => (
          <li
            className="mm-cause"
            key={i}
            style={{ '--branch': BRANCH_COLORS[i % BRANCH_COLORS.length] } as CSSProperties}
          >
            <div className="mm-cause-main">
              <span className="mm-tag">Causa</span>
              <div className="mm-cause-label">{c.label}</div>
              {c.detail && <p className="mm-branch-detail">{c.detail}</p>}
            </div>
            <span className="mm-arrow" aria-hidden="true">➜</span>
            <div className="mm-effect-main">
              <span className="mm-tag">Efectos</span>
              {c.effects.length > 0
                ? (
                  <ul className="mm-points">
                    {c.effects.map((e, j) => <li key={j}>{e}</li>)}
                  </ul>
                )
                : <p className="mm-branch-detail">—</p>}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function SolutionView({ data }: { data: MindData }) {
  return (
    <>
      <div className="mm-overall">
        <span>{data.title}</span>
        <span className="mm-overall-count">{data.problems.length} problemas</span>
      </div>
      <ul className="mm-problems">
        {data.problems.map((p, i) => (
          <li
            className="mm-problem"
            key={i}
            style={{ '--branch': BRANCH_COLORS[i % BRANCH_COLORS.length] } as CSSProperties}
          >
            <div className="mm-problem-main">
              <span className="mm-tag">Problema</span>
              <div className="mm-problem-label">{p.label}</div>
              {p.detail && <p className="mm-branch-detail">{p.detail}</p>}
            </div>
            <div className="mm-solution-main">
              <span className="mm-tag mm-tag-ok">Solución</span>
              {p.solutions.length > 0
                ? (
                  <ul className="mm-points">
                    {p.solutions.map((s, j) => <li key={j}>{s}</li>)}
                  </ul>
                )
                : <p className="mm-branch-detail">—</p>}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function layoutBody(data: MindData): ReactNode {
  switch (data.layout) {
    case 'comparison': return <ComparisonView data={data} />;
    case 'steps': return <StepsView data={data} />;
    case 'timeline': return <TimelineView data={data} />;
    case 'glossary': return <GlossaryView data={data} />;
    case 'cause': return <CauseView data={data} />;
    case 'solution': return <SolutionView data={data} />;
    default: return <TopicsView data={data} />;
  }
}

function MindmapView({ mm }: { mm: unknown }) {
  const doc = normalizeMindmap(mm);
  if (!doc || doc.sections.length === 0) return null;

  return (
    <div className="mindmap">
      {doc.sections.map((data, i) => (
        <div className="mm-section" key={`${data.title}-${i}`}>
          {layoutBody(data)}
        </div>
      ))}
    </div>
  );
}

// Formatos que acepta POST /recordings (MIME_BY_EXT en backend/src/index.js).
const IMPORT_EXTS = ['wav', 'mp3', 'm4a', 'mp4', 'aac', 'ogg', 'oga', 'opus', 'flac', 'webm'];
// El worker de prod rechaza archivos de más de 100 MB (WORKER_MAX_MB): conviene
// frenar en el cliente antes que fallar recién al transcribir.
const MAX_IMPORT_MB = 100;

/**
 * Duración del blob en segundos (S1: la cuota diaria se mide en segundos de
 * audio). objectURL + <audio>: si los metadata no llegan en 5 s devuelve 0 y
 * el server cae a ffprobe o a la estimación por bytes. El objectURL se
 * revoca siempre, haya resuelto o no.
 */
function blobDurationSeconds(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    let settled = false;
    const done = (secs: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      URL.revokeObjectURL(url);
      resolve(secs);
    };
    const timer = window.setTimeout(() => done(0), 5000);
    audio.onloadedmetadata = () => {
      const d = audio.duration;
      done(Number.isFinite(d) && d > 0 ? d : 0);
    };
    audio.onerror = () => done(0);
    audio.src = url;
  });
}

/** Mensaje `error` del cuerpo JSON del server (429 cuota/rate, 413, 400…). */
async function responseError(r: Response, fallback: string): Promise<string> {
  try {
    const body = await r.json();
    if (body && typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // cuerpo no JSON: seguimos con el fallback
  }
  return fallback;
}

/** El <audio> no puede mandar Authorization: el token viaja como query param. */
async function serverAudioUrl(audioPath?: string | null): Promise<string | null> {
  if (!audioPath) return null;
  const base = `${API}/files/${audioPath.split(/[\\/]/).pop()}`;
  const token = await getAccessToken();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/** El backend resume en segundo plano (202). Esperamos a que termine. */
async function waitForSummary(serverId: string, timeoutMs = 12 * 60 * 1000): Promise<Recording> {
  const start = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 2500));
    const res = await apiFetch(`/recordings/${serverId}`);
    if (!res.ok) throw new Error(`No se pudo consultar el resumen (HTTP ${res.status})`);
    const detail: Recording = await res.json();
    if (detail.summary) return detail;
    if (detail.status === 'error') throw new Error(detail.error || 'No se pudo resumir');
    if (Date.now() - start > timeoutMs) {
      throw new Error('El resumen está tardando demasiado. Probá de nuevo en unos minutos.');
    }
  }
}

/**
 * La transcripción corre en la cola (202). Esperamos a que tenga segmentos.
 * Timeout generoso: 2 h de audio en la VM pueden tardar ~90 min.
 */
async function waitForTranscribe(serverId: string, timeoutMs = 90 * 60 * 1000): Promise<Recording> {
  const start = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await apiFetch(`/recordings/${serverId}`);
    if (!res.ok) throw new Error(`No se pudo consultar la transcripción (HTTP ${res.status})`);
    const detail: Recording = await res.json();
    if (detail.transcript.length > 0) return detail;
    if (detail.status === 'error') throw new Error(detail.error || 'No se pudo transcribir');
    if (Date.now() - start > timeoutMs) {
      throw new Error('La transcripción está tardando demasiado. Revisá la nota más tarde.');
    }
  }
}

function localMatches(local: LocalNote, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  if (local.title.toLowerCase().includes(needle)) return true;
  return local.transcript.some((s) => s.text.toLowerCase().includes(needle));
}

function mergeNotes(server: Recording[], locals: LocalNote[], q: string, serverOk: boolean): NoteView[] {
  const byServer = new Map(server.map((s) => [s.id, s]));
  const used = new Set<string>();
  const merged: NoteView[] = [];

  for (const local of locals) {
    if (local.serverId && byServer.has(local.serverId)) {
      const s = byServer.get(local.serverId)!;
      used.add(s.id);
      merged.push({
        ...s,
        localId: local.id,
        serverId: s.id,
        title: s.title || local.title,
        status: s.status || local.status,
        error: s.summary ? undefined : (s.error || local.error),
        transcript: s.transcript?.length ? s.transcript : local.transcript,
        summary: s.summary ?? local.summary,
        mindmap: s.mindmap ?? local.mindmap,
        createdAt: s.createdAt || local.createdAt,
        hasLocalAudio: local.hasAudio,
        hasServerAudio: !!s.audioPath,
      });
      continue;
    }

    // Si la lista del servidor se cargó bien y la nota mapeada no aparece, es
    // porque el servidor la borró o porque no coincide con la búsqueda.
    if (local.serverId && serverOk) {
      if (!localMatches(local, q)) continue;
      merged.push({
        id: local.id,
        localId: local.id,
        serverId: local.serverId,
        title: local.title,
        status: local.status,
        error: local.error,
        audioPath: null,
        transcript: local.transcript,
        summary: local.summary,
        mindmap: local.mindmap,
        createdAt: local.createdAt,
        hasLocalAudio: local.hasAudio,
        hasServerAudio: false,
      });
      continue;
    }

    if (!localMatches(local, q)) continue;
    merged.push({
      id: local.id,
      localId: local.id,
      serverId: local.serverId || undefined,
      title: local.title,
      status: local.status,
      error: local.error,
      audioPath: null,
      transcript: local.transcript,
      summary: local.summary,
      mindmap: local.mindmap,
      createdAt: local.createdAt,
      hasLocalAudio: local.hasAudio,
      hasServerAudio: false,
    });
  }

  for (const s of server) {
    if (used.has(s.id)) continue;
    merged.push({
      ...s,
      serverId: s.id,
      hasLocalAudio: false,
      hasServerAudio: !!s.audioPath,
    });
  }

  return merged.sort((a, b) => {
    const at = a.createdAt || '';
    const bt = b.createdAt || '';
    return at < bt ? 1 : at > bt ? -1 : 0;
  });
}

function noteNeedsAnalysis(note: NoteView): boolean {
  return !note.summary || note.transcript.length === 0;
}

/** Estados en los que el backend ya está procesando la nota: mientras duren,
 *  la tarjeta muestra el aviso en celeste y no se ofrecen acciones de análisis
 *  (evita doble "Analizar"/"Transcribir" tras recargar la página). */
function isWorkingStatus(status: string): boolean {
  return status === 'uploading' || status === 'queued' || status === 'transcribing';
}

export default function App() {
  const auth = useAuth();
  const [serverNotes, setServerNotes] = useState<Recording[]>([]);
  const [locals, setLocals] = useState<LocalNote[]>([]);
  const [serverOk, setServerOk] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  // S2 (fila 3): borrador del input de "Cambiar servidor".
  const [apiDraft, setApiDraft] = useState(API);
  const [exportTimes, setExportTimes] = useState(true);
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [sel, setSel] = useState<NoteView | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [rec, setRec] = useState(false);
  // S3: toma en pausa (MediaRecorder.pause); el botón del header espejea el estado.
  const [recPaused, setRecPaused] = useState(false);
  // S2/S4: diálogo de nombre — tras guardar una toma o al renombrar una nota.
  const [rename, setRename] = useState<{ localId: string | null; serverId: string | null; suggested: string } | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  // T9 (S3): edición inline de hablante — renombre por nota (PATCH /speakers).
  const [speakerEdit, setSpeakerEdit] = useState<{ idx: number; from: string; draft: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeSeg, setActiveSeg] = useState<number>(-1);
  const [error, setError] = useState<string | null>(null);
  // S8: serverId cuyo detalle se está cargando; la tarjeta muestra "Cargando nota…".
  const [loadingId, setLoadingId] = useState<string | null>(null);
  // S6: panel de administración de usuarios.
  const [showUsersAdmin, setShowUsersAdmin] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const adminProbedFor = useRef<string | null>(null);
  const mr = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Debounce de la búsqueda: evita un fetch por cada keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(async () => {
    // No fetchear si Supabase está activo pero no hay sesión.
    if (supabase && !auth.session) return;
    const localList = await listLocalNotes().catch(() => [] as LocalNote[]);
    setLocals(localList);
    try {
      const r = await apiFetch(`/recordings?q=${encodeURIComponent(debouncedQ)}`);
      if (r.status === 401) {
        // Token expirado: cerrar sesión para volver al login.
        // Solo si había sesión (evita signOut durante el login).
        if (supabase && auth.session) await supabase.auth.signOut();
        setServerNotes([]);
        setServerOk(false);
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      const serverList: Recording[] = Array.isArray(data) ? data : (data?.items ?? []);
      setServerNotes(serverList);
      setServerOk(true);

      // Persistir en IndexedDB el resumen y la transcripción que ya están en el
      // servidor, para que sigan disponibles sin conexión.
      const byId = new Map(serverList.map((s) => [s.id, s]));
      let changed = false;
      const synced = localList.map((local) => {
        const s = local.serverId ? byId.get(local.serverId) : undefined;
        if (!s) return local;
        const next: LocalNote = {
          ...local,
          title: s.title || local.title,
          status: s.status || local.status,
          error: s.summary ? undefined : (s.error ?? local.error),
          transcript: s.transcript?.length ? s.transcript : local.transcript,
          summary: s.summary ?? local.summary,
          mindmap: s.mindmap ?? local.mindmap,
        };
        if (JSON.stringify(next) !== JSON.stringify(local)) changed = true;
        return next;
      });
      if (changed) {
        await Promise.all(synced.map((l, i) => (l !== localList[i] ? saveLocalNote(l) : Promise.resolve())));
        setLocals(synced);
      }
    } catch {
      setServerNotes([]);
      setServerOk(false);
    }
  }, [debouncedQ, auth.session]);

  useEffect(() => { load(); }, [load]);

  // S6: sondeo único por sesión para mostrar el botón de administración.
  useEffect(() => {
    if (!auth.session) {
      adminProbedFor.current = null;
      return;
    }
    const userId = auth.session.user.id;
    if (adminProbedFor.current === userId) return;
    adminProbedFor.current = userId;
    let cancelled = false;
    apiFetch('/admin/users')
      .then((r) => {
        if (cancelled) return;
        setIsAdmin(r.status === 200);
      })
      .catch(() => {
        if (!cancelled) setIsAdmin(false);
      });
    return () => { cancelled = true; };
  }, [auth.session]);

  const list = useMemo(
    () => mergeNotes(serverNotes, locals, q, serverOk),
    [serverNotes, locals, q, serverOk],
  );

  const refreshLocals = async () => {
    setLocals(await listLocalNotes());
  };

  const releaseObjectUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  const chooseAudio = async (note: NoteView) => {
    releaseObjectUrl();
    if (note.localId && note.hasLocalAudio) {
      const blob = await getAudio(note.localId);
      if (blob) {
        const url = URL.createObjectURL(blob);
        objectUrlRef.current = url;
        setAudioUrl(url);
        return;
      }
    }
    setAudioUrl(await serverAudioUrl(note.audioPath));
  };

  const toggleRec = async () => {
    setError(null);
    if (rec) {
      mr.current?.stop();
      setRec(false);
      setRecPaused(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      const m = new MediaRecorder(stream, { mimeType: mime });
      chunks.current = [];
      m.ondataavailable = (e) => { if (e.data.size > 0) chunks.current.push(e.data); };
      m.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks.current, { type: m.mimeType || 'audio/webm' });
        chunks.current = [];
        if (blob.size === 0) {
          setError('La grabación quedó vacía');
          return;
        }
        const localId = `local_${Date.now()}`;
        const note: LocalNote = {
          id: localId,
          serverId: null,
          title: 'Nota ' + new Date().toLocaleString(),
          createdAt: new Date().toISOString(),
          status: 'local',
          transcript: [],
          summary: null,
          mindmap: null,
          hasAudio: true,
        };
        try {
          await saveAudio(localId, blob);
          await saveLocalNote(note);
          await refreshLocals();
          // S2: al terminar la toma se pide el nombre (título sugerido
          // precargado). Cerrar sin guardar conserva el sugerido.
          setRename({ localId, serverId: null, suggested: note.title });
          setRenameDraft(note.title);
        } catch (e) {
          setError('No se pudo guardar la grabación en este dispositivo: ' + errText(e));
        }
      };
      m.start(1000);
      mr.current = m;
      setRec(true);
      setRecPaused(false);
    } catch (e) {
      setError('No se pudo acceder al micrófono: ' + errText(e));
    }
  };

  /** S3: pausa/reanuda la toma en curso. El onstop de mr conserva los chunks
   *  acumulados, así que detener tras una pausa guarda una sola nota con todo. */
  const pauseRec = () => {
    try {
      mr.current?.pause();
      setRecPaused(true);
    } catch (e) {
      setError('No se pudo pausar la grabación: ' + errText(e));
    }
  };

  const resumeRec = () => {
    try {
      mr.current?.resume();
      setRecPaused(false);
    } catch (e) {
      setError('No se pudo reanudar la grabación: ' + errText(e));
    }
  };

  /**
   * Importa un archivo de audio externo (botón o dropzone): lo guarda en
   * IndexedDB como nota local con status 'local' — el mismo camino que una
   * grabación — para que "Analizar" la suba y la procese con el pipeline
   * existente. La validación de formato/tamaño replica la del backend para
   * fallar temprano y con mensaje claro.
   */
  const importFile = async (file: File) => {
    if (rec) {
      setError('Terminá la grabación antes de importar un archivo');
      return;
    }
    setError(null);
    const hasExt = file.name.includes('.');
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!hasExt || !IMPORT_EXTS.includes(ext)) {
      setError(`Formato no soportado${hasExt ? ` (.${ext})` : ''}. Formatos válidos: ${IMPORT_EXTS.join(', ')}`);
      return;
    }
    if (file.size === 0) {
      setError('El archivo está vacío');
      return;
    }
    if (file.size > MAX_IMPORT_MB * 1024 * 1024) {
      setError(`El archivo supera el límite de ${MAX_IMPORT_MB} MB`);
      return;
    }
    const localId = `local_${Date.now()}`;
    const note: LocalNote = {
      id: localId,
      serverId: null,
      title: file.name.replace(/\.[^.]+$/, '') || 'Nota importada',
      createdAt: new Date().toISOString(),
      status: 'local',
      transcript: [],
      summary: null,
      mindmap: null,
      hasAudio: true,
      fileName: file.name,
    };
    try {
      await saveAudio(localId, file);
      await saveLocalNote(note);
      await refreshLocals();
      // Mismo diálogo de nombre que tras grabar (S2): título precargado con
      // el nombre del archivo; cerrar sin guardar conserva ese título.
      setRename({ localId, serverId: null, suggested: note.title });
      setRenameDraft(note.title);
    } catch (e) {
      setError('No se pudo guardar el archivo en este dispositivo: ' + errText(e));
    }
  };

  /**
   * S2/S4: confirma el nombre del diálogo. Local-only renombra la nota local;
   * con serverId hace PATCH al servidor y sincroniza la copia local (S4).
   */
  const confirmRename = async () => {
    if (!rename) return;
    const target = rename;
    const title = renameDraft.trim() || target.suggested;
    try {
      if (target.serverId) {
        const r = await apiFetch(`/recordings/${target.serverId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        });
        if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`);
        const detail: Recording = await r.json();
        await syncLocal(target.serverId, detail);
        setSel((prev) => (prev && prev.serverId === target.serverId ? { ...prev, title: detail.title || title } : prev));
      } else if (target.localId) {
        const existing = await getLocalNote(target.localId);
        if (existing && existing.title !== title) {
          await saveLocalNote({ ...existing, title });
        }
      }
      await load();
    } catch (e) {
      setError(errText(e, 'No se pudo guardar el nombre'));
    } finally {
      setRename(null);
    }
  };

  const open = async (note: NoteView) => {
    setAnswer('');
    setActiveSeg(-1);
    let view = note;

    if (note.serverId) {
      setLoadingId(note.serverId);
      try {
        const r = await apiFetch(`/recordings/${note.serverId}`);
        if (r.ok) {
          const detail: Recording = await r.json();
          view = {
            ...note,
            ...detail,
            localId: note.localId,
            serverId: note.serverId,
            hasLocalAudio: note.hasLocalAudio,
            hasServerAudio: !!detail.audioPath,
            title: detail.title || note.title,
          };
        } else if (r.status === 401) {
          setError('Sesión expirada. Volvé a iniciar sesión.');
          if (supabase) await supabase.auth.signOut();
        } else if (r.status === 404) {
          view = {
            ...note,
            status: note.localId ? 'local' : 'error',
            error: note.localId ? undefined : 'La nota ya no existe en el servidor',
          };
        }
      } catch {
        // Sin red: usamos la copia local si existe.
      }
      setLoadingId(null);
    }

    setSel(view);
    await chooseAudio(view);
    if (window.innerWidth < 900) {
      setTimeout(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    }
  };

  const close = () => {
    setSel(null);
    setAnswer('');
    setActiveSeg(-1);
    setAudioUrl(null);
    releaseObjectUrl();
    if (audioRef.current) audioRef.current.pause();
  };

  const toggle = async (note: NoteView) => {
    if (sel && (sel.localId === note.localId && sel.serverId === note.serverId)) {
      close();
      return;
    }
    await open(note);
  };

  const uploadBlob = async (local: LocalNote, blob: Blob): Promise<Recording> => {
    const fd = new FormData();
    // fileName real en archivos importados: el backend valida la extensión.
    fd.append('audio', blob, local.fileName || 'nota.webm');
    // Duración medida en el navegador para que la cuota del día (S1) cobre lo
    // real. Si da 0 igual se manda: el server fallbacka a ffprobe/bytes.
    fd.append('duration', String(Math.round(await blobDurationSeconds(blob))));
    fd.append('title', local.title);
    const r = await apiFetch('/recordings', { method: 'POST', body: fd });
    if (!r.ok) throw new Error(await responseError(r, `No se pudo subir el audio (HTTP ${r.status})`));
    return r.json();
  };

  const uploadAudioToServer = async (serverId: string, blob: Blob, fileName?: string) => {
    const fd = new FormData();
    fd.append('audio', blob, fileName || 'nota.webm');
    fd.append('duration', String(Math.round(await blobDurationSeconds(blob))));
    const r = await apiFetch(`/recordings/${serverId}/audio`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error(await responseError(r, `No se pudo re-subir el audio (HTTP ${r.status})`));
    return r.json();
  };

  /**
   * Sube (si hace falta) y transcribe la nota. `transcribeOnly` (S6) saltea el
   * resumen: el detalle ofrece "Transcribir" aparte de "Resumir", y "Analizar"
   * de la tarjeta llama con `false` para encadenar ambos pasos (S5).
   */
  const analyze = async (note: NoteView, transcribeOnly = false) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setAnswer('');
    let local: LocalNote | undefined;
    try {
      local = note.localId ? await getLocalNote(note.localId) : undefined;
      let serverId = note.serverId || local?.serverId || null;
      let detail: Recording | null = null;

      if (!serverId) {
        if (!local) throw new Error('Esta nota no está en este dispositivo. No hay audio para analizar.');
        const blob = await getAudio(local.id);
        if (!blob) throw new Error('El audio local ya fue liberado. No se puede analizar sin audio.');
        local = { ...local, status: 'uploading', error: undefined };
        await saveLocalNote(local);
        await refreshLocals();
        const created = await uploadBlob(local, blob);
        serverId = created.id;
        detail = created;
        local = { ...local, serverId, status: created.status || 'queued' };
        await saveLocalNote(local);
        await refreshLocals();
      }

      const needsTranscribe = !note.transcript.length;
      if (needsTranscribe) {
        if (!note.hasServerAudio && !note.audioPath && local?.hasAudio) {
          const blob = await getAudio(local.id);
          if (!blob) throw new Error('El audio local ya fue liberado.');
          detail = await uploadAudioToServer(serverId, blob, local?.fileName);
        }
        const r = await apiFetch(`/recordings/${serverId}/transcribe`, { method: 'POST' });
        if (!r.ok) {
          const body = await r.text();
          let msg = body;
          try { msg = JSON.parse(body)?.error || body; } catch { /* cuerpo no JSON */ }
          throw new Error(msg || `Error al transcribir (HTTP ${r.status})`);
        }
        // 202: la cola procesa en background; esperamos los segmentos.
        setServerNotes((prev) => prev.map((s) => (s.id === serverId ? { ...s, status: 'transcribing', error: undefined } : s)));
        detail = await waitForTranscribe(serverId);
      }

      if (!transcribeOnly && (!note.summary || needsTranscribe)) {
        const r = await apiFetch(`/recordings/${serverId}/summarize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ template: 'class' }),
        });
        if (!r.ok) throw new Error(await r.text() || `Error al resumir (HTTP ${r.status})`);
        const started: Recording = await r.json();
        if (started.status === 'summarizing') {
          setServerNotes((prev) => prev.map((s) => (s.id === serverId ? { ...s, status: 'summarizing', error: undefined } : s)));
          setSel((prev) => (prev ? { ...prev, status: 'summarizing' } : prev));
          detail = await waitForSummary(serverId);
        } else {
          detail = started;
        }
      }

      if (!detail) {
        const r = await apiFetch(`/recordings/${serverId}`);
        if (r.ok) detail = await r.json();
      }

      if (local && detail) {
        local = {
          ...local,
          serverId,
          title: detail.title || local.title,
          status: detail.status || 'ready',
          error: detail.error,
          transcript: detail.transcript || local.transcript,
          summary: detail.summary ?? local.summary,
          mindmap: detail.mindmap ?? local.mindmap,
        };
        await saveLocalNote(local);
        await refreshLocals();
      }

      await load();
      if (detail && serverId) {
        const view: NoteView = {
          ...detail,
          serverId,
          localId: local?.id,
          hasLocalAudio: !!local?.hasAudio,
          hasServerAudio: !!detail.audioPath,
        };
        setSel(view);
        await chooseAudio(view);
      }
    } catch (e) {
      setError(errText(e, transcribeOnly ? 'No se pudo transcribir' : 'No se pudo analizar la nota'));
      if (local) {
        const failed = { ...local, status: 'error', error: errText(e, 'Error de análisis') };
        await saveLocalNote(failed).catch(() => {});
        await refreshLocals().catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  };

  const summarize = async () => {
    if (!sel) return;
    if (!sel.serverId) {
      await analyze(sel);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(`/recordings/${sel.serverId}/summarize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template: 'class' }),
      });
      if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`);
      const started: Recording = await r.json();
      if (started.status === 'summarizing') {
        setServerNotes((prev) => prev.map((s) => (s.id === sel.serverId ? { ...s, status: 'summarizing', error: undefined } : s)));
        setSel({ ...sel, status: 'summarizing' });
      }
      const detail = started.status === 'summarizing'
        ? await waitForSummary(sel.serverId)
        : started;
      await syncLocal(sel.serverId, detail);
      setSel({ ...sel, ...detail, hasServerAudio: !!detail.audioPath });
      await load();
    } catch (e) {
      setError(errText(e, 'No se pudo resumir'));
    } finally {
      setBusy(false);
    }
  };

  const syncLocal = async (serverId: string, detail: Recording) => {
    const local = locals.find((l) => l.serverId === serverId);
    if (!local) return;
    const updated: LocalNote = {
      ...local,
      title: detail.title || local.title,
      status: detail.status || local.status,
      error: detail.error,
      transcript: detail.transcript || local.transcript,
      summary: detail.summary ?? local.summary,
      mindmap: detail.mindmap ?? local.mindmap,
    };
    await saveLocalNote(updated);
    await refreshLocals();
  };

  // T9 (S3): renombra el hablante de la nota en el server y aplica el
  // resultado (el server devuelve el recording con el overlay aplicado).
  const saveSpeakerEdit = async () => {
    const edit = speakerEdit;
    const sid = sel?.serverId;
    setSpeakerEdit(null);
    if (!edit || !sid) return;
    const to = edit.draft.trim();
    if (!to || to === edit.from) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(`/recordings/${sid}/speakers`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: edit.from, to }),
      });
      if (!r.ok) throw new Error(await responseError(r, `HTTP ${r.status}`));
      const detail: Recording = await r.json();
      await syncLocal(sid, detail);
      setSel((prev) => (prev && prev.serverId === sid ? { ...prev, transcript: detail.transcript } : prev));
    } catch (e) {
      setError(errText(e, 'No se pudo renombrar el hablante'));
    } finally {
      setBusy(false);
    }
  };

  const ask = async () => {
    if (!sel?.serverId) {
      setError('Analizá la nota primero para poder preguntarle a ApIA.');
      return;
    }
    if (!question.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(`/recordings/${sel.serverId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      setAnswer(j.answer || 'Sin respuesta.');
    } catch (e) {
      setError(errText(e, 'No se pudo preguntar a ApIA'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!sel) return;
    if (!confirm(`¿Eliminar "${sel.title}"? Se borrará también el audio guardado en este dispositivo.`)) return;
    setBusy(true);
    setError(null);
    try {
      if (sel.serverId) {
        const r = await apiFetch(`/recordings/${sel.serverId}`, { method: 'DELETE' });
        if (!r.ok && r.status !== 404) throw new Error(`No se pudo eliminar del servidor (HTTP ${r.status})`);
      }
      if (sel.localId) await deleteLocalNote(sel.localId);
      close();
      await load();
    } catch (e) {
      setError(errText(e, 'No se pudo eliminar la nota'));
    } finally {
      setBusy(false);
    }
  };

  const releaseAudio = async () => {
    if (!sel?.localId || !sel.hasLocalAudio) return;
    if (!confirm('Se borrará el audio guardado en este dispositivo. La transcripción, el resumen y el mapa se conservan. ¿Continuar?')) return;
    setBusy(true);
    setError(null);
    try {
      await deleteAudio(sel.localId);
      const local = await getLocalNote(sel.localId);
      if (local) {
        await saveLocalNote({ ...local, hasAudio: false });
        await refreshLocals();
      }
      setSel({ ...sel, hasLocalAudio: false });
      setAudioUrl(null);
      releaseObjectUrl();
    } catch (e) {
      setError(errText(e, 'No se pudo liberar el audio'));
    } finally {
      setBusy(false);
    }
  };

  const seek = (start: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = start;
      audioRef.current.play();
    }
  };

  const exportTranscript = () => {
    if (!sel || sel.transcript.length === 0) return;
    const csvCell = (value: string) => `"${String(value).replace(/"/g, '""')}"`;
    let body: string;
    if (exportTimes) {
      const rows = ['"Tiempo","Transcripción"'];
      for (const s of sel.transcript) {
        rows.push(`${csvCell(fmtTimestamp(s.start))},${csvCell(s.text)}`);
      }
      body = '\uFEFF' + rows.join('\r\n') + '\r\n';
    } else {
      body = sel.transcript.map((s) => s.text).join('\n');
    }
    const blob = new Blob([body], { type: exportTimes ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const safeTitle = (sel.title || 'transcripcion').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || 'transcripcion';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeTitle}.${exportTimes ? 'csv' : 'txt'}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // S1: splash mientras se resuelve la sesión — la app nunca se pinta antes
  // que Login (mismo gate que Android: sin parpadeo del contenido principal).
  if (supabase && auth.loading) {
    return <AuthSplash />;
  }
  if (supabase && !auth.session) {
    return <LoginScreen auth={auth} />;
  }

  const onTimeUpdate = (e: SyntheticEvent<HTMLAudioElement>) => {
    const t = e.currentTarget.currentTime;
    if (!sel) return;
    const idx = sel.transcript.findIndex((s) => t >= s.start && t < s.end);
    setActiveSeg(idx);
  };

  return (
    <div
      className="app"
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        // relatedTarget null = el pointer salió de la ventana: reset completo.
        if (!e.relatedTarget) {
          dragDepth.current = 0;
          setDragOver(false);
          return;
        }
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        const f = e.dataTransfer.files?.[0];
        if (f) void importFile(f);
      }}
    >
      <div className="header">
        <div className="brand">
          <h1>Lecmap</h1>
          <p className="tagline">Tus clases, en un mapa</p>
        </div>
        {/* S2: fila de botones propia — con toma activa Salir queda oculto (no
            tiene sentido salir en una grabación) y la pausa es SÓLO ícono,
            con ancho fijo: el header no se desplaza entre estados. */}
        <div className="header-actions">
          {auth.session && !rec && (
            <button className="btn btn-secondary" onClick={() => auth.signOut()} title="Cerrar sesión">Salir</button>
          )}
          {auth.session && !rec && (
            <button
              className="btn btn-secondary"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy}
              title="Importar un archivo de audio grabado en otro dispositivo"
            >
              Importar
            </button>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept={`audio/*,${IMPORT_EXTS.map((e) => `.${e}`).join(',')}`}
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void importFile(f);
            }}
          />
          {rec && (
            <button
              className="btn btn-secondary btn-icon"
              onClick={recPaused ? resumeRec : pauseRec}
              disabled={busy}
              title={recPaused ? 'Reanudar' : 'Pausar'}
              aria-label={recPaused ? 'Reanudar grabación' : 'Pausar grabación'}
            >
              {recPaused ? '▶' : '⏸'}
            </button>
          )}
          <button className={`btn ${rec ? 'btn-recording' : 'btn-primary'}`} onClick={toggleRec} disabled={busy}>
            {rec ? '■ Detener' : '● Grabar'}
          </button>
        </div>
        {/* S2 fila 3: email/servidor + Cambiar servidor (espejo de Android). */}
        {auth.session && (
          <div className="header-meta">
            <span className="header-meta-info" title={API}>
              {auth.session.user?.email || API}
            </span>
            <div className="header-meta-links">
              {isAdmin && (
                <button className="header-meta-link" onClick={() => setShowUsersAdmin(true)}>
                  Usuarios
                </button>
              )}
              <button
                className="header-meta-link"
                onClick={() => {
                  setApiDraft(API);
                  setShowSettings((v) => !v);
                }}
              >
                Cambiar servidor
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="toolbar">
        <input
          className="search-input"
          placeholder="Buscar en transcripciones..."
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button className="btn btn-secondary" onClick={load} disabled={busy}>Buscar</button>
      </div>

      {/* S2/S4: diálogo de nombre (tras grabar o al renombrar). */}
      {rename && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}>
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, width: 'min(420px, calc(100vw - 32px))' }}>
            <h3 style={{ margin: '0 0 4px', color: 'var(--text)', fontSize: 17 }}>
              {rename.serverId ? 'Renombrar' : 'Guardar grabación'}
            </h3>
            <p style={{ color: 'var(--text2)', fontSize: 13, margin: '0 0 12px' }}>
              {rename.serverId ? 'Nuevo nombre de la nota.' : 'Poné un nombre a la nota. Podés cambiarlo después.'}
            </p>
            <input
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void confirmRename();
                if (e.key === 'Escape') setRename(null);
              }}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 14, boxSizing: 'border-box' }}
            />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
              <button className="btn btn-secondary" onClick={() => setRename(null)}>Cancelar</button>
              <button className="btn btn-primary" onClick={() => void confirmRename()}>Guardar</button>
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="settings-panel">
          <div className="settings-row">
            <span className="settings-label">API</span>
            <input
              className="settings-input"
              value={apiDraft}
              onChange={(e) => setApiDraft(e.target.value)}
              placeholder="https://api.ejemplo.com"
              aria-label="URL del servidor"
            />
            <button
              className="btn btn-primary"
              disabled={!apiDraft.trim() || apiDraft.trim() === API}
              onClick={() => {
                writeApiOverride(apiDraft.trim());
                window.location.reload();
              }}
            >
              Guardar
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                writeApiOverride(null);
                window.location.reload();
              }}
            >
              Restablecer
            </button>
          </div>
          <p className="settings-help">
            Autenticación vía Supabase. Sesión: {auth.session?.user?.email ?? '—'}.
          </p>
        </div>
      )}

      {isAdmin && showUsersAdmin && (
        <UsersAdmin
          apiFetch={apiFetch}
          onError={setError}
          onClose={() => setShowUsersAdmin(false)}
        />
      )}

      {error && (
        <div className="error-msg" style={{ marginBottom: 12 }}>
          {error}
          <button
            className="btn btn-secondary"
            style={{ marginLeft: 8, padding: '2px 8px' }}
            onClick={() => setError(null)}
          >
            ✕
          </button>
        </div>
      )}

      {busy && <div style={{ color: 'var(--text2)', fontSize: 13, marginBottom: 8 }}>Procesando…</div>}

      <div className="main-grid">
        <div className="sidebar">
          {!serverOk && locals.length === 0 && (
            <p style={{ color: 'var(--text2)', textAlign: 'center', marginTop: 20 }}>
              Sin conexión al servidor. Las notas locales se pueden grabar y analizar cuando vuelva la red.
            </p>
          )}
          {list.length === 0 && serverOk && (
            <p style={{ color: 'var(--text2)', textAlign: 'center', marginTop: 40 }}>Sin grabaciones aún</p>
          )}
          {list.map((note) => {
            const active = !!sel && sel.localId === note.localId && sel.serverId === note.serverId;
            return (
              <div
                key={note.serverId || note.localId || note.id}
                className={`rec-item ${active ? 'active' : ''}`}
                onClick={() => toggle(note)}
                role="button"
                tabIndex={0}
                aria-expanded={active}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(note); } }}
              >
                <div className="rec-title">{note.title}</div>
                {/* S7: sin estado crudo "summarizing" cuando ya hay label de resumen. */}
                {note.status !== 'summarizing' && (
                  <div className={`rec-status ${note.status}`}>
                    {note.serverId || isWorkingStatus(note.status) ? note.status : 'local'}
                    {note.hasLocalAudio ? ' · audio local' : ''}
                  </div>
                )}
                {/* S8: label mientras se carga el detalle del servidor. */}
                {loadingId && note.serverId === loadingId && (
                  <div style={{ marginTop: 8, color: 'var(--accent)', fontSize: 12 }}>
                    Cargando nota…
                  </div>
                )}
                {note.status === 'summarizing' ? (
                  <div style={{ marginTop: 8, color: 'var(--accent)', fontSize: 12 }}>
                    Resumiendo… puede tardar unos minutos
                  </div>
                ) : noteNeedsAnalysis(note) && !isWorkingStatus(note.status) && (note.serverId || note.hasLocalAudio) ? (
                  <button
                    className="btn btn-secondary"
                    style={{ marginTop: 8, padding: '4px 10px', fontSize: 12 }}
                    disabled={busy}
                    onClick={(e) => { e.stopPropagation(); analyze(note); }}
                  >
                    {note.serverId ? 'Analizar' : 'Analizar (subir audio)'}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="detail" ref={detailRef}>
          {!sel && <div className="detail-empty">Elegí una grabación o grabá una nueva</div>}
          {sel && (
            <>
              <div className="detail-header">
                <h2>{sel.title}</h2>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button className="btn btn-secondary" onClick={close} title="Cerrar detalle">Cerrar ✕</button>
                  <button className="btn btn-danger" onClick={remove} disabled={busy || sel.status === 'summarizing'}>Eliminar nota</button>
                </div>
              </div>

              {sel.error && <div className="error-msg">{sel.error}</div>}

              {sel.status === 'summarizing' && (
                <div className="summary-box" style={{ color: 'var(--accent)', marginBottom: 12 }}>
                  Resumiendo la clase en segundo plano… puede tardar unos minutos. Podés seguir usando la app.
                </div>
              )}

              <div className="player">
                {audioUrl
                  ? <audio ref={audioRef} controls onTimeUpdate={onTimeUpdate} src={audioUrl} />
                  : (
                    <div className="summary-box" style={{ color: 'var(--text2)' }}>
                      Audio no disponible en este dispositivo.
                      {sel.hasLocalAudio && ' (el audio local no se pudo abrir)'}
                    </div>
                  )}
              </div>

              <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
                {sel.serverId || sel.hasLocalAudio ? (
                  /* S6: en el detalle solo "Transcribir" + "Resumir"; "Analizar"
                     vive únicamente en la tarjeta y encadena ambos pasos.
                     Mientras la nota está en proceso no se ofrece re-análisis. */
                  isWorkingStatus(sel.status) ? null : (
                    <button className="btn btn-primary" onClick={() => analyze(sel, true)} disabled={busy || sel.status === 'summarizing'}>
                      {sel.serverId ? 'Transcribir' : 'Transcribir (subir audio)'}
                    </button>
                  )
                ) : (
                  <span style={{ color: 'var(--text2)', fontSize: 13, alignSelf: 'center' }}>
                    Audio liberado: no queda audio para reanalizar.
                  </span>
                )}
                {sel.transcript.length > 0 && (
                  <button className="btn btn-secondary" onClick={summarize} disabled={busy || sel.status === 'summarizing'}>Resumir</button>
                )}
                {/* S4: renombrar con el diálogo de título (mismo modal que S2). */}
                <button
                  className="btn btn-secondary"
                  onClick={() => {
                    setRename({ localId: sel.localId ?? null, serverId: sel.serverId ?? null, suggested: sel.title });
                    setRenameDraft(sel.title);
                  }}
                  disabled={busy}
                >
                  Renombrar
                </button>
                {sel.hasLocalAudio && (
                  <button className="btn btn-secondary" onClick={releaseAudio} disabled={busy || sel.status === 'summarizing'}>Liberar audio</button>
                )}
              </div>

              {sel.summary && (
                <div className="section">
                  <h3>Resumen</h3>
                  <div className="summary-box">{sel.summary}</div>
                </div>
              )}

              {sel.mindmap && (
                <div className="section">
                  <h3>Mapa de ideas</h3>
                  <MindmapView mm={sel.mindmap} />
                </div>
              )}

              {sel.transcript.length > 0 && (
                <div className="section">
                  <div className="transcript-toolbar">
                    <h3>Transcripción</h3>
                    <div className="transcript-actions">
                      <label className="transcript-check">
                        <input
                          type="checkbox"
                          checked={exportTimes}
                          onChange={(e) => setExportTimes(e.target.checked)}
                        />
                        Tiempos
                      </label>
                      <button className="btn btn-secondary" onClick={exportTranscript}>Exportar</button>
                    </div>
                  </div>
                  <div className="transcript-card">
                    {sel.transcript.map((s, i) => (
                      <div key={i} className={`transcript-line ${activeSeg === i ? 'active' : ''}`} onClick={() => seek(s.start)}>
                        <div className="transcript-time">{fmtTimestamp(s.start)}</div>
                        <div className="transcript-text">
                          {s.speaker && speakerEdit?.idx === i ? (
                            <input
                              className="transcript-speaker-edit"
                              value={speakerEdit.draft}
                              autoFocus
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setSpeakerEdit({ ...speakerEdit, draft: e.target.value })}
                              onBlur={saveSpeakerEdit}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveSpeakerEdit();
                                if (e.key === 'Escape') setSpeakerEdit(null);
                              }}
                            />
                          ) : s.speaker ? (
                            <span
                              className="transcript-speaker"
                              title="Renombrar hablante"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (sel.serverId) setSpeakerEdit({ idx: i, from: s.speaker, draft: s.speaker });
                              }}
                            >
                              {s.speaker}
                            </span>
                          ) : null}
                          {s.text}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="section">
                <h3>Preguntar a ApIA</h3>
                <div className="qa-section">
                  <input
                    className="qa-input"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder="Preguntale a ApIA… ¿Cuáles fueron las conclusiones?"
                  />
                  <button className="btn btn-primary" onClick={ask} disabled={busy}>Preguntar</button>
                </div>
                {answer && <div className="answer-box">{answer}</div>}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Dropzone: overlay al arrastrar un archivo sobre la ventana.
          pointerEvents none para no robarle el drop a los hijos. */}
      {dragOver && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 60,
            pointerEvents: 'none',
            background: 'rgba(0,0,0,0.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              border: '2px dashed var(--border)',
              borderRadius: 12,
              padding: '32px 48px',
              background: 'var(--surface)',
              color: 'var(--text)',
              textAlign: 'center',
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 600 }}>Soltá el archivo de audio acá</div>
            <div style={{ opacity: 0.8, marginTop: 6, fontSize: 13 }}>
              {IMPORT_EXTS.join(', ')} · hasta {MAX_IMPORT_MB} MB
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
