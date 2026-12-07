import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { GrafanaObservability, GrafanaObservabilityProps, ObservabilityManifest } from '../../src';
import { shopManifest } from '../helpers';

// Valores ficticios: ningun ID de cuenta de 12 digitos, ningun dominio real (el paquete es publico y el gate G13 escanea tambien los tests).
export const HOSTNAME = 'grafana.shop.example';
export const TAGS = { 'nextep:project': 'shop', 'nextep:environment': 'dev' } as const;

export interface Env {
  stack: cdk.Stack;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  listener: elbv2.IApplicationListener;
  albSg: ec2.ISecurityGroup;
  alb: elbv2.IApplicationLoadBalancer;
  zone: route53.IHostedZone;
}

/** Recursos importados, como los recibe un consumidor real desde el stack de red. */
export function env(): Env {
  const stack = new cdk.Stack(new cdk.App(), 'DemoStack');
  const vpc = ec2.Vpc.fromVpcAttributes(stack, 'Vpc', {
    vpcId: 'vpc-0a1b2c3d4e5f6a7b8',
    availabilityZones: ['zone-a', 'zone-b'],
    privateSubnetIds: ['subnet-0a1b2c3d4e5f6a7b8', 'subnet-0b1c2d3e4f5a6b7c8'],
    privateSubnetRouteTableIds: ['rtb-0a1b2c3d4e5f6a7b8', 'rtb-0b1c2d3e4f5a6b7c8'],
  });
  const albSg = ec2.SecurityGroup.fromSecurityGroupId(stack, 'AlbSg', 'sg-0a1b2c3d4e5f6a7b8', { mutable: false });
  const alb = elbv2.ApplicationLoadBalancer.fromApplicationLoadBalancerAttributes(stack, 'Alb', {
    loadBalancerArn: cdk.Fn.join('', ['arn:aws:elasticloadbalancing:us-east-2:', cdk.Aws.ACCOUNT_ID, ':loadbalancer/app/shop-dev/0123456789abcdef']),
    securityGroupId: albSg.securityGroupId,
    loadBalancerDnsName: 'shop-dev-123.us-east-2.elb.amazonaws.com',
    loadBalancerCanonicalHostedZoneId: 'Z0000000000000',
  });
  const listener = elbv2.ApplicationListener.fromApplicationListenerAttributes(stack, 'Listener', {
    listenerArn: cdk.Fn.join('', ['arn:aws:elasticloadbalancing:us-east-2:', cdk.Aws.ACCOUNT_ID, ':listener/app/shop-dev/0123456789abcdef/0123456789abcdef']),
    securityGroup: albSg,
  });
  const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z0000000000001', zoneName: 'shop.example' });
  return { stack, vpc, cluster: ecs.Cluster.fromClusterAttributes(stack, 'Cluster', { clusterName: 'shop-dev', vpc, securityGroups: [] }), listener, albSg, alb, zone };
}

export function hostIngress(e: Env, priority = 100): GrafanaObservabilityProps['ingress'] {
  return { kind: 'alb-host', listener: e.listener, loadBalancer: e.alb, hostedZone: e.zone, hostname: HOSTNAME, priority };
}

export function propsFor(e: Env, over: Partial<GrafanaObservabilityProps> = {}, manifest: ObservabilityManifest = shopManifest()): GrafanaObservabilityProps {
  return { manifest, host: { vpc: e.vpc, cluster: e.cluster }, ingress: hostIngress(e), logRetention: logs.RetentionDays.ONE_MONTH, tags: TAGS, ...over };
}

export interface Built {
  e: Env;
  grafana: GrafanaObservability;
  template: Template;
  json: string;
}

export function build(over: Partial<GrafanaObservabilityProps> = {}, manifest?: ObservabilityManifest): Built {
  const e = env();
  const grafana = new GrafanaObservability(e.stack, 'Grafana', propsFor(e, over, manifest));
  const template = Template.fromStack(e.stack);
  return { e, grafana, template, json: JSON.stringify(template.toJSON()) };
}

type Json = Record<string, unknown>;

export function taskDefProps(t: Template): Json {
  const defs = Object.values(t.findResources('AWS::ECS::TaskDefinition'));
  if (defs.length !== 1) throw new Error(`se esperaba 1 task definition y hay ${defs.length}`);
  return defs[0]!.Properties as Json;
}

export function containerDef(t: Template): Json {
  return (taskDefProps(t).ContainerDefinitions as Json[])[0]!;
}

export function envNames(t: Template): string[] {
  return (containerDef(t).Environment as { Name: string }[]).map((x) => x.Name);
}

export function envValue(t: Template, name: string): unknown {
  return (containerDef(t).Environment as { Name: string; Value: unknown }[]).find((x) => x.Name === name)?.Value;
}

/** Todas las sentencias IAM de todos los roles/policies del template, con el nombre del recurso que las contiene. */
export function statements(t: Template): { owner: string; effect: string; actions: string[]; resource: unknown; sid?: string }[] {
  const out: { owner: string; effect: string; actions: string[]; resource: unknown; sid?: string }[] = [];
  for (const [owner, res] of Object.entries(t.findResources('AWS::IAM::Policy'))) {
    const doc = (res.Properties as Json).PolicyDocument as { Statement: Json[] };
    for (const s of doc.Statement) out.push({ owner, effect: String(s.Effect), actions: ([] as string[]).concat(s.Action as string | string[]), resource: s.Resource, sid: s.Sid as string | undefined });
  }
  return out;
}
