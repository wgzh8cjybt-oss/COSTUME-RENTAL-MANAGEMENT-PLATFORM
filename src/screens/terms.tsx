"use client";

import { useApp } from "@/client/app-context";
import type { MessageKey } from "@/i18n/dictionaries";
import { Card, ErrorState, Screen, Section, Skeleton } from "@/ui/kit";

const KEYS = [
  ["terms.rental", "terms.rental"],
  ["terms.return", "terms.return"],
  ["terms.deposit", "terms.deposit"],
  ["terms.delivery", "terms.delivery"],
] as const;

/** Rental / return / deposit terms written by the owner (never invented here). */
export function TermsScreen() {
  const { t, settings, settingsError, reloadSettings } = useApp();
  return (
    <Screen title={t("terms.title")}>
      {settingsError && <ErrorState onRetry={reloadSettings} />}
      {!settings && !settingsError && <Skeleton className="h-64" />}
      {settings && (
        <div className="space-y-5">
          {KEYS.map(([key, title]) => (
            <Section key={key} title={t(title as MessageKey)}>
              <Card>
                {settings.texts[key] ? (
                  <p className="whitespace-pre-line text-[15px] leading-relaxed">{settings.texts[key]}</p>
                ) : (
                  <p className="text-sm text-hint">{t("terms.missing")}</p>
                )}
              </Card>
            </Section>
          ))}
          {settings.pickup.address && (
            <Section title={t("terms.pickup")}>
              <Card className="space-y-1">
                <p>{settings.pickup.address}</p>
                {settings.pickup.weekdays.length > 0 && settings.pickup.openTime && settings.pickup.closeTime && (
                  <p className="text-sm text-hint">
                    {t("terms.schedule")}: {settings.pickup.weekdays.map((d) => t(`weekday.${d}` as MessageKey)).join(", ")} · {settings.pickup.openTime}–{settings.pickup.closeTime}
                  </p>
                )}
                {settings.pickup.instructions && <p className="text-sm text-hint">{settings.pickup.instructions}</p>}
              </Card>
            </Section>
          )}
        </div>
      )}
    </Screen>
  );
}
