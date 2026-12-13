import KeyRound from "lucide-react-native/icons/key-round";
import Laptop from "lucide-react-native/icons/laptop";
import Pencil from "lucide-react-native/icons/pencil";
import Smartphone from "lucide-react-native/icons/smartphone";
import Tablet from "lucide-react-native/icons/tablet";
import Trash2 from "lucide-react-native/icons/trash-2";
import { StyleSheet, View } from "react-native";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { Button } from "../../ui/controls";
import { ListRow } from "../../ui/list";
import { space } from "../../ui/tokens";

const deviceIcon = (name: string) => {
  const normalized = name.toLocaleLowerCase();
  if (/(phone|mobile|iphone|android)/.test(normalized)) return Smartphone;
  if (/(tablet|ipad)/.test(normalized)) return Tablet;
  if (/(laptop|computer|macbook|chromebook)/.test(normalized)) return Laptop;
  return KeyRound;
};

/**
 * One passkey: its name over its provider and creation date. The whole row
 * is the button that opens its menu (Rename, Delete), so assistive
 * technology reaches the menu as one element; the ⋮ only shows that a
 * menu is there.
 */
export function PasskeyListRow({
  name,
  details,
  disabled,
  onRename,
  onDelete,
}: {
  readonly name: string;
  readonly details: string | undefined;
  readonly disabled: boolean;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}) {
  const locale = useAppLocale();
  return (
    <ListRow
      icon={deviceIcon(name)}
      label={name}
      description={details}
      below={
        <View style={styles.actions}>
          <Button
            width="content"
            variant="text"
            size="small"
            icon={Pencil}
            label={m.security_passkey_rename({}, { locale })}
            accessibilityLabel={m.security_passkey_rename_label(
              { name },
              { locale }
            )}
            disabled={disabled}
            onPress={onRename}
          />
          <Button
            width="content"
            variant="dangerText"
            size="small"
            icon={Trash2}
            label={m.security_passkey_delete({}, { locale })}
            accessibilityLabel={m.security_passkey_delete_label(
              { name },
              { locale }
            )}
            disabled={disabled}
            onPress={onDelete}
          />
        </View>
      }
    />
  );
}

const styles = StyleSheet.create({
  actions: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    marginTop: space.xxs,
  },
});
