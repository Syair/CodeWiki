/**
 * The DOM ids of what a Feature map URL opens: the open Feature domain's
 * panel and the selected Feature's detail, each with its title. The card
 * that controls each, and the focus that lands on its title, both ask here,
 * so the two cannot disagree. A view holds at most one of each.
 */
export const PANEL_ID = "panel";
export const PANEL_TITLE_ID = "panel-title";
export const DETAIL_ID = "detail";
export const DETAIL_TITLE_ID = "detail-title";
/** The open Feature domain's card and the selected Feature's: the view scrolls to them, so each is seen with what it opened. */
export const OPEN_CARD_ID = "open-domain";
export const SELECTED_CARD_ID = "selected-feature";
