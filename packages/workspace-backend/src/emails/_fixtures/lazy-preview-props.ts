/**
 * Gives the react-email preview a template's props, built only when the
 * preview reads them, so loading the template for a real send builds none.
 */
export const setLazyPreviewProps = <Props>(
  template: (props: Props) => unknown,
  createProps: () => Props
) => {
  Object.defineProperty(template, "PreviewProps", {
    configurable: true,
    enumerable: true,
    get: createProps,
  });
};
