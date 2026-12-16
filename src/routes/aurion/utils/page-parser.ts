// PageParser.ts

import type { EventDetails, Person } from "../../../types/aurion";

export class PageParser {
    static parseViewState(body: string): string {
        const match = body.match(
            /<input type="hidden" name="javax.faces.ViewState" id="j_id1:javax.faces.ViewState:0" value="([^"]+)" autocomplete="off" \/>/
        );
        if (!match) throw new Error("ViewState non trouvé");
        return match[1]!;
    }

    static parseFormId(body: string): string {
        const from = "{PrimeFaces.ab({s:";
        const to = ",f:";
        const snippet = body.substring(
            body.indexOf(">chargerSousMenu = function()"),
            body.indexOf(">chargerSousMenu = function()") + 300
        );
        const idxFrom = snippet.indexOf(from);
        const idxTo = snippet.indexOf(to);
        if (idxFrom === -1 || idxTo === -1)
            throw new Error("FormId non trouvé");
        return snippet
            .substring(idxFrom + from.length, idxTo)
            .replace(/"/g, "");
    }

    static parseIdInit(body: string): string {
        const from = 'name="form:idInit" value="';
        const startIndex = body.indexOf(from);
        if (startIndex === -1) throw new Error("idInit non trouvé");
        const idxTo = body.indexOf('"', startIndex + from.length);
        return body.substring(startIndex + from.length, idxTo);
    }

    static parseMenuId(body: string, keyword = "Mes notes</span>"): string {
        const searchStart = body.indexOf(keyword) - 300;
        const searchEnd = body.indexOf(keyword);
        if (searchStart < 0 || searchEnd < 0)
            throw new Error("MenuId zone non trouvée");
        const snippet = body.substring(searchStart, searchEnd);
        const from = "form:sidebar_menuid':'";
        const to = "'})";
        const idxFrom = snippet.indexOf(from);
        const idxTo = snippet.indexOf(to);
        if (idxFrom === -1 || idxTo === -1)
            throw new Error("MenuId non trouvé");
        return snippet.substring(idxFrom + from.length, idxTo);
    }

    static parseFormIdGrade(body: string): string {
        const to = "Date Ascending";
        const snippet = body.substring(
            body.indexOf(to) - 400,
            body.indexOf(to)
        );
        const from = `<div class="EmptyBox10"></div><div id="form:`;
        const toDelim = `" class="ui-datatable ui-widget`;
        const idxFrom = snippet.indexOf(from);
        const idxTo = snippet.indexOf(toDelim);
        if (idxFrom === -1 || idxTo === -1)
            throw new Error("FormIdGrade non trouvé");
        return snippet.substring(idxFrom + from.length, idxTo);
    }

    static parseFormIdPlanning(body: string): string {
        const regex = /PrimeFaces\.cw\("Schedule","schedule",\{id:"([^"]+)"/;
        const match = body.match(regex);
        if (!match || match.length < 2 || !match[1]) {
            throw new Error("FormIdPlanning non trouvé");
        }
        const fullId = match[1];
        return fullId;
    }

    /**
     * Aurion HTML-escapes the `&` of its labels (`M&amp;T`). Undo the entities
     * it emits, `&amp;` last: unescaping it first would turn a doubly-encoded
     * `&amp;lt;` into a real `<` instead of the literal `&lt;` it spells.
     */
    private static decodeEntities(text: string): string {
        return text
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#0?39;|&apos;/g, "'")
            .replace(/&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .trim();
    }

    private static extractSpan(cell?: string): string {
        if (!cell) return "";
        const match = cell.match(/<span class="preformatted ">([^<]+)<\/span>/);
        return match ? PageParser.decodeEntities(match[1]!) : "";
    }

    static parseSidebarMenuIdForMonPlanning(body: string): string {
        const regex =
            /onclick="[^"]*?PrimeFaces\.addSubmitParam\('form',\{'form:sidebar':'form:sidebar','form:sidebar_menuid':'(\d+)'\}[^"]*?"[^>]*?>[^<]*<span class="ui-menuitem-icon ui-icon fa fa-calendar-alt"><\/span><span class="ui-menuitem-text">Mon Planning<\/span>/;
        const match = body.match(regex);
        if (!match || match.length < 2 || !match[1]) {
            console.error("Sidebar menu id for 'Mon Planning' non trouvé");
            console.log(body.substring(20000, 50000)); // Debug output
            return "0";
        }
        return match[1];
    }

    static parseGrades(body: string): any[] {
        const gradeRows = body.match(/<tr[^>]*>([\s\S]*?)<\/tr>/g);
        if (!gradeRows) {
            throw new Error("Erreur: récupération des notes");
        }
        if (gradeRows.length === 0) {
            throw new Error("Erreur: aucune note trouvée");
        }
        return gradeRows.map((row) => {
            const cells = row.match(/<td[^>]*>([\s\S]*?)<\/td>/g) || [];
            return {
                date: PageParser.extractSpan(cells[0]),
                code: PageParser.extractSpan(cells[1]),
                name: PageParser.extractSpan(cells[2]),
                grade: PageParser.extractSpan(cells[3]),
                coefficient: PageParser.extractSpan(cells[4]),
                average: PageParser.extractSpan(cells[5]),
                min: PageParser.extractSpan(cells[6]),
                max: PageParser.extractSpan(cells[7]),
                median: PageParser.extractSpan(cells[8]),
                standardDeviation: PageParser.extractSpan(cells[9]),
                comment: PageParser.extractSpan(cells[10]),
            };
        });
    }

    static parseAbsences(body: string): any[] {
        const absRows = body.match(/<tr data-ri="[^>]*>([\s\S]*?)<\/tr>/g);
        if (!absRows) {
            throw new Error("Erreur: récupération des absences");
        }
        if (absRows.length === 0) {
            throw new Error("Erreur: aucune absence trouvée");
        }
        return absRows.map((row) => {
            const date = PageParser.decodeEntities(
                (row.match(
                    /<td role="gridcell" style="text-align: left">([^<]+)<\/td>/
                ) || [, ""])[1] ?? ""
            );
            const cells = [
                ...row.matchAll(/<td role="gridcell">([^<]*)<\/td>/g),
            ].map((m) => PageParser.decodeEntities(m[1] ?? ""));
            return {
                date,
                type: cells[0],
                duration: cells[1],
                time: cells[2],
                class: cells[3],
                teacher: cells[4],
            };
        });
    }

    /**
     * The event dialog returned by Aurion's `eventSelect` ajax call. Tabs
     * (Intervenants, Apprenants (N), Groupes…) are located by their label,
     * then resolved to their panel through the tab's href, because the
     * `j_idt*` ids of the tables themselves are not stable.
     */
    static parseEventDetails(body: string): EventDetails {
        if (!body.includes("form:modaleDetail")) {
            throw new Error("Détail de l'événement non trouvé");
        }
        const decode = (v: string) =>
            PageParser.decodeEntities(v.replace(/<[^>]*>/g, ""));

        const rowsOf = (label: RegExp): string[][] => {
            const tab = [
                ...body.matchAll(/<a href="#([^"]+)"[^>]*>([^<]*)<\/a>/g),
            ].find((m) => label.test(m[2] ?? ""));
            if (!tab?.[1]) return [];
            const start = body.indexOf(`id="${tab[1]}"`);
            if (start === -1) return [];
            const next = body.indexOf(
                'class="ui-tabs-panel',
                body.indexOf(">", start)
            );
            const panel = body.slice(start, next === -1 ? undefined : next);
            return [
                ...panel.matchAll(/<tr data-ri="[^>]*>([\s\S]*?)<\/tr>/g),
            ].map((row) =>
                [...(row[1] ?? "").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
                    (c) => decode(c[1] ?? "")
                )
            );
        };

        const people = (label: RegExp): Person[] =>
            rowsOf(label).map(([lastName, firstName]) => ({
                lastName: lastName ?? "",
                firstName: firstName ?? "",
            }));

        return {
            teachers: people(/^Intervenants/),
            students: people(/^Apprenants/),
            groups: rowsOf(/^Groupes/).map(([code, label]) => ({
                code: code ?? "",
                label: label ?? "",
            })),
        };
    }
}
