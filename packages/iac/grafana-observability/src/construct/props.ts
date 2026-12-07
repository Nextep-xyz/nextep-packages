import * as cdk from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { ObservabilityManifest } from '../types';

/** Ingress por host: el default. Cookies y origen separados de los de la aplicacion. */
export interface AlbHostIngress {
  readonly kind: 'alb-host';
  /** Listener HTTPS (con certificado) del balanceador publico, importado CON su security group: de ahi sale la regla de entrada de la task. */
  readonly listener: elbv2.IApplicationListener;
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  readonly hostedZone: route53.IHostedZone;
  /** FQDN de Grafana (`grafana.shop.example`). Sin comodines. El certificado del listener debe cubrirlo: lo verifica la regla NX-OBS-001. */
  readonly hostname: string;
  /** Prioridad de la regla del listener (unica en el listener). */
  readonly priority: number;
}

/** Ingress por ruta, solo para quien aun no tiene dominio. Mezcla el origen de Grafana con el de la aplicacion: exige `access: login`. */
export interface AlbPathIngress {
  readonly kind: 'alb-path';
  readonly listener: elbv2.IApplicationListener;
  /** Ruta con `/` inicial y sin `/` final (`/grafana`). */
  readonly path: string;
  readonly priority: number;
  /** URL publica completa de Grafana, con la ruta (`https://<host>/grafana/`): Grafana la usa para sus redirecciones. */
  readonly rootUrl: string;
}

/** Sin exposicion: acceso por tunel (port-forward SSM) o VPN. */
export interface NoIngress {
  readonly kind: 'none';
}

export type GrafanaIngress = AlbHostIngress | AlbPathIngress | NoIngress;

/**
 * Acceso. El DEFAULT es `kiosk` (decision de producto): anonimo con rol `Viewer` FIJO (la prop no expone el rol), sin Explore ni edicion, pensado
 * para una pantalla sin teclado. `login` apaga el anonimo. El admin existe siempre (secreto en Secrets Manager).
 */
export type GrafanaAccess =
  | {
      readonly mode: 'kiosk';
      /** Restringe la regla del listener a estos CIDR. Opcional: recomendado si la pantalla tiene IP fija. */
      readonly allowedCidrs?: readonly string[];
      /** Permite incrustar Grafana en un iframe. Default `true`; `false` lo impide. */
      readonly embedding?: boolean;
    }
  | { readonly mode: 'login'; readonly embedding?: boolean };

/**
 * Ventana de encendido: la aporta el proyecto (el construct no inventa un horario). Se implementa con acciones programadas de Application
 * Auto Scaling sobre el servicio: `on` lo deja en 1 task y `off` en 0.
 */
export interface PowerWindow {
  readonly onCron: appscaling.CronOptions;
  readonly offCron: appscaling.CronOptions;
  readonly timeZone?: cdk.TimeZone;
}

export interface GrafanaObservabilityProps {
  /** Se valida (G1) y se renderiza al construir: un manifiesto invalido hace fallar el synth con todos los problemas. */
  readonly manifest: ObservabilityManifest;
  readonly host: { readonly vpc: ec2.IVpc; readonly cluster: ecs.ICluster };
  readonly ingress: GrafanaIngress;
  /** Por defecto `{ mode: 'kiosk' }`. */
  readonly access?: GrafanaAccess;
  /** Por defecto 256 CPU / 1024 MiB. */
  readonly size?: { readonly cpu?: 256 | 512; readonly memoryMiB?: 1024 | 2048 };
  readonly power?: PowerWindow;
  /** Obligatoria y sin default: la retencion sale de la fuente unica del proyecto (NX-LOG-001). */
  readonly logRetention: logs.RetentionDays;
  /** Tags `nextep:*` del proyecto (obligatorios). Se aplican a todo lo que crea el construct. */
  readonly tags: Readonly<Record<string, string>>;
  /** Del EFS (el estado de Grafana) y del log group. Por defecto `RETAIN`. */
  readonly removalPolicy?: cdk.RemovalPolicy;
  /** Subredes de la task y del EFS. Por defecto, las privadas con salida (la capa privada de la VPC de tres capas). */
  readonly vpcSubnets?: ec2.SubnetSelection;
  /** Donde escribir el contexto de build de la imagen. Por defecto, bajo el `outdir` del ensamblado de la nube. */
  readonly imageContextDir?: string;
}
