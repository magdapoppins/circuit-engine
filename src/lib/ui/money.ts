// The price shown on the kit screen. Change it here and nowhere else.
/** 1 kit = 100 credits = EUR 9.50 (the EUR 19 pack holds 200 credits). */
export const KIT_PRICE = { credits: 100, eur: 9.5 } as const;
/** The credit pack the 402 card offers. */
export const CREDIT_PACK = { credits: 200, eur: 19 } as const;

export const eurOf = (credits: number) => (credits * KIT_PRICE.eur) / KIT_PRICE.credits;
export const eur = (amount: number) => `EUR ${amount.toFixed(2)}`;
/** "EUR 9.50" for a number of credits. */
export const creditsAsEur = (credits: number) => eur(eurOf(credits));
/** "1 kit = 100 credits = EUR 9.50" */
export const PRICE_LINE = `1 kit = ${KIT_PRICE.credits} credits = ${eur(KIT_PRICE.eur)}`;
