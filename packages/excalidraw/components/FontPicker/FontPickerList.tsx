import React, {
  useMemo,
  useState,
  useRef,
  useEffect,
  useCallback,
  type KeyboardEventHandler,
} from "react";

import { type FontFamilyValues } from "@excalidraw/element/types";

import {
  arrayToList,
  FONT_FAMILY,
  CHINESE_FONT_NAMES,
  getFontFamilyString,
  getFontPair,
} from "@excalidraw/common";

import type { ValueOf } from "@excalidraw/common/utility-types";

import { Fonts } from "../../fonts";
import { useI18n } from "../../i18n";
import {
  useApp,
  useAppProps,
  useExcalidrawContainer,
  useStylesPanelMode,
} from "../App";
import { PropertiesPopover } from "../PropertiesPopover";
import { QuickSearch } from "../QuickSearch";
import { ScrollableList } from "../ScrollableList";
import { TopPicksTip } from "../TopPicksDnD/TopPicksTip";
import DropdownMenuGroup from "../dropdownMenu/DropdownMenuGroup";
import {
  DropDownMenuItemBadgeType,
  DropDownMenuItemBadge,
} from "../dropdownMenu/DropdownMenuItem";
import MenuItemContent from "../dropdownMenu/DropdownMenuItemContent";
import { getDropdownMenuItemClassName } from "../dropdownMenu/common";
import {
  FontFamilyCodeIcon,
  FontFamilyHeadingIcon,
  FontFamilyNormalIcon,
  FreedrawIcon,
} from "../icons";

import { useFontPickerDnD } from "./fontTopPicksDnD";
import { fontPickerKeyHandler } from "./keyboardNavHandlers";

import type { JSX } from "react";
import type { ExcalidrawFontFace } from "../../fonts/ExcalidrawFontFace";

export interface FontDescriptor {
  value: number;
  icon: JSX.Element;
  text: string;
  deprecated?: true;
  badge?: {
    type: ValueOf<typeof DropDownMenuItemBadgeType>;
    placeholder: string;
  };
}

interface FontPickerListProps {
  chineseFamily: number | null;
  selectedFontFamily: FontFamilyValues | null;
  onSelect: (value: number) => void;
  onHover: (value: number) => void;
  onLeave: () => void;
  onOpen: () => void;
  onClose: () => void;
  /** present only while the top picks are customized */
  onResetTopPicks?: () => void;
}

export const getFontFamilyIcon = (
  fontFamily: FontFamilyValues,
): JSX.Element => {
  switch (fontFamily) {
    case FONT_FAMILY.Excalifont:
    case FONT_FAMILY.Virgil:
      return FreedrawIcon;
    case FONT_FAMILY.Nunito:
    case FONT_FAMILY.Helvetica:
      return FontFamilyNormalIcon;
    case FONT_FAMILY["Lilita One"]:
      return FontFamilyHeadingIcon;
    case FONT_FAMILY["Comic Shanns"]:
    case FONT_FAMILY.Cascadia:
      return FontFamilyCodeIcon;
    default:
      return FontFamilyNormalIcon;
  }
};

export const getFontFamilyLabel = (
  fontFamily: FontFamilyValues,
  fontFaces: ExcalidrawFontFace[],
) =>
  // prefer our config as the browser resolved names may be wrapped in quotes and such
  CHINESE_FONT_NAMES[fontFamily] ??
  Object.entries(FONT_FAMILY).find(([, id]) => id === fontFamily)?.[0] ??
  fontFaces[0]?.fontFace?.family ??
  "Unknown";

const FontPickerListItem = ({
  font,
  order,
  isHovered,
  isSelected,
  onSelect,
  onPreview,
}: {
  font: FontDescriptor;
  order: number;
  isHovered: boolean;
  isSelected: boolean;
  onSelect: (id: number) => void;
  onPreview: (id: number) => void;
}) => {
  const ref = useRef<HTMLButtonElement>(null);
  const dnd = useFontPickerDnD();
  useEffect(() => {
    if (!isHovered) {
      return;
    }
    if (order === 0) {
      // scroll into the first item differently, so it's visible what is above (i.e. group title)
      ref.current?.scrollIntoView?.({ block: "end" });
    } else {
      ref.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [isHovered, order]);

  return (
    <button
      ref={ref}
      type="button"
      value={font.value}
      className={getDropdownMenuItemClassName("", isSelected, isHovered)}
      title={font.text}
      // allow to tab between search and selected font
      tabIndex={isSelected ? 0 : -1}
      aria-pressed={isSelected}
      onFocus={() => onPreview(font.value)}
      onClick={(e) => {
        onSelect(Number(e.currentTarget.value));
      }}
      onMouseMove={() => {
        // don't live-preview fonts the dragged one merely passes over
        if (!dnd?.dragState && !isHovered) {
          onPreview(font.value);
        }
      }}
      onPointerDown={
        dnd && font.value
          ? (event) => dnd.startSourceDrag(event, font.value)
          : undefined
      }
    >
      <MenuItemContent
        icon={font.icon}
        badge={
          font.badge && (
            <DropDownMenuItemBadge type={font.badge.type}>
              {font.badge.placeholder}
            </DropDownMenuItemBadge>
          )
        }
        textStyle={{
          fontFamily:
            CHINESE_FONT_NAMES[font.value] ??
            (font.value
              ? getFontFamilyString({ fontFamily: font.value })
              : undefined),
        }}
      >
        {font.text}
      </MenuItemContent>
    </button>
  );
};

export const FontPickerList = React.memo(
  ({
    chineseFamily,
    selectedFontFamily,
    onSelect,
    onHover,
    onLeave,
    onOpen,
    onClose,
    onResetTopPicks,
  }: FontPickerListProps) => {
    const { t, langCode } = useI18n();
    const languageNames = useMemo(() => {
      try {
        return new Intl.DisplayNames(langCode, { type: "language" });
      } catch {
        // Development pseudo-locales do not have BCP 47 language tags.
        return new Intl.DisplayNames("en", { type: "language" });
      }
    }, [langCode]);
    const [hoveredId, setHoveredId] = useState<number | null>(null);
    const { container } = useExcalidrawContainer();
    const app = useApp();
    const { fonts } = app;
    const { showDeprecatedFonts } = useAppProps();
    const stylesPanelMode = useStylesPanelMode();
    // present only when the top picks are customizable
    const dnd = useFontPickerDnD();

    const [searchTerm, setSearchTerm] = useState("");
    const inputRef = useRef<HTMLInputElement>(null);
    const allFonts = useMemo(
      () =>
        Array.from(Fonts.registered.entries())
          .filter(
            ([_, { metadata }]) => !metadata.private && !metadata.fallback,
          )
          .map(([familyId, { metadata, fontFaces }]) => {
            const fontDescriptor = {
              value: familyId,
              icon: getFontFamilyIcon(familyId),
              text: getFontFamilyLabel(familyId, fontFaces),
            };

            if (metadata.deprecated) {
              Object.assign(fontDescriptor, {
                deprecated: metadata.deprecated,
                badge: {
                  type: DropDownMenuItemBadgeType.RED,
                  placeholder: t("fontList.badge.old"),
                },
              });
            }

            return fontDescriptor as FontDescriptor;
          })
          .sort((a, b) =>
            a.text.toLowerCase() > b.text.toLowerCase() ? 1 : -1,
          ),
      [langCode, t],
    );

    const sceneFamilies = useMemo(
      () =>
        new Set(
          fonts.getSceneFamilies().flatMap((family) => {
            const { latin, chinese } = getFontPair(family);
            return chinese ? [latin, chinese] : [latin];
          }),
        ),
      // cache per selected font family, so hover re-render won't mess it up
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [selectedFontFamily],
    );

    const chineseFonts = useMemo(
      () => [
        { value: 0, text: t("buttons.reset"), icon: FontFamilyNormalIcon },
        ...Object.entries(CHINESE_FONT_NAMES).map(([id, text]) => ({
          value: Number(id),
          text,
          icon: getFontFamilyIcon(Number(id)),
        })),
      ],
      [t, langCode],
    );

    const groups = useMemo(() => {
      const groupFonts = (language: "en" | "zh", fonts: FontDescriptor[]) => ({
        language,
        scene: fonts.filter((font) => sceneFamilies.has(font.value)),
        available: fonts.filter(
          (font) =>
            !sceneFamilies.has(font.value) &&
            (showDeprecatedFonts || !font.deprecated),
        ),
      });
      return [groupFonts("en", allFonts), groupFonts("zh", chineseFonts)];
    }, [allFonts, chineseFonts, sceneFamilies, showDeprecatedFonts]);

    const visibleFonts = useMemo(
      () => groups.flatMap((group) => [...group.scene, ...group.available]),
      [groups],
    );
    const filteredFonts = useMemo(
      () =>
        arrayToList(
          visibleFonts.filter((font) =>
            font.text.toLowerCase().includes(searchTerm),
          ),
        ),
      [visibleFonts, searchTerm],
    );

    const hoveredFont =
      filteredFonts.find((font) => font.value === hoveredId) ??
      (searchTerm
        ? filteredFonts[0]
        : filteredFonts.find((font) => font.value === selectedFontFamily));

    const previewFont = useCallback(
      (id: number) => {
        setHoveredId(id);
        onHover(id);
      },
      [onHover],
    );

    // Create a wrapped onSelect function that preserves caret position
    const wrappedOnSelect = useCallback(
      (fontFamily: FontFamilyValues) => {
        // Save caret position before font selection if editing text
        let savedSelection: { start: number; end: number } | null = null;
        if (app.state.editingTextElement) {
          const textEditor = app.ownerDocument.querySelector(
            ".excalidraw-wysiwyg",
          ) as HTMLTextAreaElement;
          if (textEditor) {
            savedSelection = {
              start: textEditor.selectionStart,
              end: textEditor.selectionEnd,
            };
          }
        }

        onSelect(fontFamily);

        // Restore caret position after font selection if editing text
        if (app.state.editingTextElement && savedSelection) {
          setTimeout(() => {
            const textEditor = app.ownerDocument.querySelector(
              ".excalidraw-wysiwyg",
            ) as HTMLTextAreaElement;
            if (textEditor && savedSelection) {
              textEditor.focus();
              textEditor.selectionStart = savedSelection.start;
              textEditor.selectionEnd = savedSelection.end;
            }
          }, 0);
        }
      },
      [onSelect, app.state.editingTextElement],
    );

    const onKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>(
      (event) => {
        const handled = fontPickerKeyHandler({
          event,
          inputRef,
          hoveredFont,
          filteredFonts,
          onSelect: wrappedOnSelect,
          onHover: previewFont,
          onClose,
        });

        if (handled) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      [hoveredFont, filteredFonts, wrappedOnSelect, previewFont, onClose],
    );

    useEffect(() => {
      onOpen();

      return () => {
        onClose();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const renderSection = (title: string, fonts: FontDescriptor[]) => {
      const rows = fonts.filter((font) =>
        font.text.toLowerCase().includes(searchTerm),
      );
      return rows.length ? (
        <DropdownMenuGroup title={title}>
          {rows.map((font) => (
            <FontPickerListItem
              key={font.value}
              font={font}
              order={filteredFonts.findIndex((row) => row.value === font.value)}
              isSelected={
                font.value === selectedFontFamily ||
                font.value === chineseFamily
              }
              isHovered={font.value === hoveredFont?.value}
              onSelect={wrappedOnSelect}
              onPreview={previewFont}
            />
          ))}
        </DropdownMenuGroup>
      ) : null;
    };

    return (
      <PropertiesPopover
        className="properties-content"
        container={container}
        style={{ width: "15rem" }}
        onClose={() => {
          onClose();

          // Refocus text editor when font picker closes if we were editing text
          if (app.state.editingTextElement) {
            setTimeout(() => {
              const textEditor = app.ownerDocument.querySelector(
                ".excalidraw-wysiwyg",
              ) as HTMLTextAreaElement;
              if (textEditor) {
                textEditor.focus();
              }
            }, 0);
          }
        }}
        onPointerLeave={() => {
          setHoveredId(null);
          onLeave();
        }}
        onKeyDown={onKeyDown}
        preventAutoFocusOnTouch={!!app.state.editingTextElement}
      >
        {stylesPanelMode === "full" && (
          <QuickSearch
            ref={inputRef}
            placeholder={t("quickSearch.placeholder")}
            onChange={(term) => {
              setSearchTerm(term);
              const first =
                term &&
                visibleFonts.find((font) =>
                  font.text.toLowerCase().includes(term),
                );
              if (first) {
                previewFont(first.value);
              } else {
                setHoveredId(null);
                onLeave();
              }
            }}
          />
        )}
        <ScrollableList
          className="dropdown-menu fonts manual-hover"
          placeholder={t("fontList.empty")}
        >
          {filteredFonts.length
            ? groups.map(({ language, scene, available }) => {
                const sceneSection = renderSection(
                  t("fontList.sceneFonts"),
                  scene,
                );
                const availableSection = renderSection(
                  t("fontList.availableFonts"),
                  available,
                );
                return sceneSection || availableSection ? (
                  <div key={language}>
                    <strong>{languageNames.of(language)}</strong>
                    {sceneSection}
                    {availableSection}
                  </div>
                ) : null;
              })
            : null}
        </ScrollableList>
        {dnd && (
          <TopPicksTip
            className="FontPicker__tip"
            tip={t("fontList.topPicksTip")}
            onReset={onResetTopPicks}
            resetTitle={t("fontList.resetTopPicks")}
          />
        )}
      </PropertiesPopover>
    );
  },
  (prev, next) =>
    prev.chineseFamily === next.chineseFamily &&
    prev.selectedFontFamily === next.selectedFontFamily &&
    !!prev.onResetTopPicks === !!next.onResetTopPicks,
);
