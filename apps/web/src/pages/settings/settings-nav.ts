import { useLingui } from "@lingui/react/macro";
import {
  Brain,
  Building2,
  CloudDownload,
  Cpu,
  CreditCard,
  FlaskConical,
  Gauge,
  KeyRound,
  Layers,
  ListPlus,
  MessageCircle,
  Monitor,
  Settings,
  ShieldCheck,
  Tags,
  Volume2,
  Wallet,
  Workflow,
  Zap,
} from "lucide-react";
import type { ComponentType } from "react";
import type { SettingsSection } from "../shell/shell-overlay-url";

export type SettingsNavItem = {
  id: SettingsSection;
  label: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  /** Optional sidebar group heading (e.g. "任务与工作流"). */
  group?: string;
  /** One line under the page title, only where the name alone does not say what the page is for. */
  description?: string;
};

/** The settings sections this deployment offers, in nav order; a Space's own page opens from Spaces. */
export function useSettingsNavItems(available: {
  messaging: boolean;
  wallet: boolean;
  computer: boolean;
  billing: boolean;
  updates: boolean;
  labs: boolean;
}): SettingsNavItem[] {
  const { t } = useLingui();
  return [
    // Ordered by how many people need each page: the essentials, then optional features, then
    // the account's usage and admin pages.
    { id: "general", label: t`General`, icon: Settings },
    { id: "models", label: t`Models`, icon: Cpu, description: t`Which LLMs your bots use.` },
    {
      id: "confirmations",
      label: t`Approvals`,
      icon: ShieldCheck,
      description: t`When bots check with you before acting.`,
    },
    {
      id: "vault",
      label: t`Vault`,
      icon: KeyRound,
      description: t`Logins and keys your bots can use.`,
    },
    ...(available.wallet
      ? [
          {
            id: "wallet" as const,
            label: t`Wallet`,
            icon: Wallet,
            description: t`Where your bots pay from.`,
          },
        ]
      : []),
    {
      id: "memory",
      label: t`Memory`,
      icon: Brain,
      description: t`What your bots remember between chats.`,
    },
    {
      id: "voice",
      label: t`Voice`,
      icon: Volume2,
      description: t`Calls, dictation, and replies read aloud.`,
    },
    ...(available.messaging
      ? [
          {
            id: "messaging" as const,
            label: t`Messaging`,
            icon: MessageCircle,
            description: t`Chat with your bots from other apps.`,
          },
        ]
      : []),
    ...(available.computer
      ? [{ id: "computer" as const, label: t`Computers`, icon: Monitor }]
      : []),
    {
      id: "workflows",
      group: "任务与工作流",
      label: "工作流",
      icon: Workflow,
      description: "管理多套看板工作流、自定义状态列顺序及每列自动交接 Bot。",
    },
    {
      id: "labels",
      group: "任务与工作流",
      label: "标签",
      icon: Tags,
      description: "管理空间工单的配色标签库，看板卡片与工单详情同步展示。",
    },
    {
      id: "properties",
      group: "任务与工作流",
      label: "属性",
      icon: ListPlus,
      description: "为工单扩展自定义属性字段（文本、数字、单选、日期、开关、链接）。",
    },
    {
      id: "quick-actions",
      group: "任务与工作流",
      label: "快捷操作",
      icon: Zap,
      description: "把常用请求存成工单详情页的一键操作按钮，点击即发给 Bot 执行。",
    },
    ...(available.labs ? [{ id: "labs" as const, group: "工作区与账户", label: t`Labs`, icon: FlaskConical }] : []),
    { id: "usage", group: "工作区与账户", label: t`Usage`, icon: Gauge },
    ...(available.billing ? [{ id: "billing" as const, group: "工作区与账户", label: t`Billing`, icon: CreditCard }] : []),
    {
      id: "spaces",
      group: "工作区与账户",
      label: t`Spaces`,
      icon: Layers,
      description: t`Spaces keep work apart. Bots, chats, memory and computers never cross between them.`,
    },
    { id: "organization", group: "工作区与账户", label: t`Organization`, icon: Building2 },
    ...(available.updates
      ? [{ id: "updates" as const, group: "工作区与账户", label: t`Updates`, icon: CloudDownload }]
      : []),
  ];
}
