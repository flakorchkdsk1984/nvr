/**
 * Central AI & Statistics Taxonomy shared across backend services and exposed via /api/stats/meta
 * so frontend charts, KPI cards, and timeline filters stay 100% consistent.
 */

export const ALLOWED_AI_CATEGORIES = ['persona', 'animal', 'vehiculo'] as const;
export const ALLOWED_AI_CLASSES = ['persona', 'perro', 'gato', 'auto', 'moto', 'bicicleta'] as const;
export const ALLOWED_DAY_NIGHT = ['day', 'night', 'unknown'] as const;

export type AiCategory = (typeof ALLOWED_AI_CATEGORIES)[number];
export type AiClass = (typeof ALLOWED_AI_CLASSES)[number];
export type DayNightMode = (typeof ALLOWED_DAY_NIGHT)[number];

export interface CategoryMeta {
  id: AiCategory;
  label: string;
  color: string;
  symbol: string;
}

export interface ClassMeta {
  id: AiClass;
  category: AiCategory;
  label: string;
  pluralLabel: string;
  color: string;
  symbol: string;
}

export const CATEGORY_META: Record<AiCategory, CategoryMeta> = {
  persona: {
    id: 'persona',
    label: 'Persona',
    color: '#10b981', // Emerald - matches live overlay & thumbnail badges
    symbol: '🧑',
  },
  animal: {
    id: 'animal',
    label: 'Animal',
    color: '#f59e0b', // Amber
    symbol: '🐾',
  },
  vehiculo: {
    id: 'vehiculo',
    label: 'Vehículo',
    color: '#3b82f6', // Blue
    symbol: '🚗',
  },
};

export const CLASS_META: Record<AiClass, ClassMeta> = {
  persona: {
    id: 'persona',
    category: 'persona',
    label: 'Persona',
    pluralLabel: 'Personas',
    color: '#10b981',
    symbol: '🧑',
  },
  gato: {
    id: 'gato',
    category: 'animal',
    label: 'Gato',
    pluralLabel: 'Gatos',
    color: '#f59e0b',
    symbol: '🐱',
  },
  perro: {
    id: 'perro',
    category: 'animal',
    label: 'Perro',
    pluralLabel: 'Perros',
    color: '#fb923c', // Distinct warm orange within Amber family for colorblind separation
    symbol: '🐶',
  },
  auto: {
    id: 'auto',
    category: 'vehiculo',
    label: 'Auto',
    pluralLabel: 'Autos',
    color: '#3b82f6',
    symbol: '🚗',
  },
  moto: {
    id: 'moto',
    category: 'vehiculo',
    label: 'Moto',
    pluralLabel: 'Motos',
    color: '#60a5fa',
    symbol: '🏍️',
  },
  bicicleta: {
    id: 'bicicleta',
    category: 'vehiculo',
    label: 'Bicicleta',
    pluralLabel: 'Bicicletas',
    color: '#06b6d4',
    symbol: '🚲',
  },
};

export interface VersionAnnotation {
  version: string;
  timestampUtc: string;
  label: string;
  note: string;
}

/**
 * Known behavioral milestones of the NVR & AI pipeline so historical comparisons explain
 * shifts honestly instead of attributing pipeline changes to street traffic.
 */
export const PIPELINE_MILESTONES: VersionAnnotation[] = [
  {
    version: 'v1.0.0',
    timestampUtc: '2026-11-22T03:31:52.713Z',
    label: 'Inicio movimiento sin IA',
    note: 'Solo eventos de movimiento por píxeles; sin clasificación ni filtro de estáticos.',
  },
  {
    version: 'v1.1.0',
    timestampUtc: '2026-12-04T23:19:40.000Z',
    label: 'v1.1.0 · IA YOLOX-Tiny MVP',
    note: 'Activa clasificación persona/animal/vehículo; aún sin filtro de autos estacionados.',
  },
  {
    version: 'v1.2.0',
    timestampUtc: '2026-12-04T23:46:55.000Z',
    label: 'v1.2.0 · StaticVehicleFilter',
    note: 'Suprime vehículos estacionados repetitivos para evitar inflación de conteos.',
  },
  {
    version: 'v1.3.0-live',
    timestampUtc: '2026-12-05T02:08:33.000Z',
    label: 'v1.3.0-live · Overlay vivo + recobro autos rápidos',
    note: 'Mejora umbral nocturno, recobro de autos rápidos y seguimiento suave.',
  },
];

export const UNCLASSIFIED_BUCKET = 'sin_clase';
export const STATS_SCHEMA_VERSION = '1.0.0';
