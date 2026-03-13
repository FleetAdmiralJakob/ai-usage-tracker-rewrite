declare module "node-notifier" {
  export function notify(
    options: {
      title: string;
      message: string;
      wait?: boolean;
      appID?: string;
    },
    callback?: () => void,
  ): void;
}
