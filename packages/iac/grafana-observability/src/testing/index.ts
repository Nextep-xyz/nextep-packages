// Subruta `@nextep/grafana-observability/testing`: helpers de gates para los proyectos que consumen el paquete. No importa CDK ni Jest.
export { findUncovered, coveredTypesFromPacks, declaredFromTargets } from './find-uncovered';
export type { CoverageException, CoveredType, FindUncoveredOptions, FindUncoveredResult, Subject, SynthResource, SynthTemplate } from './find-uncovered';
