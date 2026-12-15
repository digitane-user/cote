# mellow

SNSの小規模なセルフホスト用MVPです。Web画面は `index.html` 1つ、アカウント・投稿・DMのAPIとリアルタイム通知は `server.js` が担当します。

## ローカル起動

1. Node.js 20以降をインストールします。
2. このフォルダーで `npm install` を実行します。
3. `npm start` を実行します。
4. `http://localhost:4173` を開き、アカウントを作成します。

別の人と使う場合は、同じサーバーURLを共有してください。相手もアカウントを作成し、DM画面でユーザーIDを検索します。アプリはHTTPSとWebSocketに対応したNode.jsホスティングにデプロイしてください。

## Renderへデプロイする場合

1. RenderでGitHubリポジトリ `digitane-user/cote` を使ってWeb Serviceを作成します。
2. Build Commandを `npm install`、Start Commandを `npm start` にします。Renderが指定する `PORT` はサーバーが自動で使用します。
3. Persistent Diskを `/var/data` にマウントし、環境変数 `DATA_DIR=/var/data` を設定します。これでアカウント、投稿、DMのデータがデプロイ後も保持されます。
4. デプロイ後、発行されたHTTPS URLでアプリを開きます。

## GitHubへ登録

このフォルダーはGitリポジトリとして初期化済みで、`origin` は `https://github.com/digitane-user/cote.git` に設定されています。変更をGitHubへ反映する場合は、次のコマンドを実行します。

```powershell
git add .
git commit -m "Update mellow SNS app"
git push
```

`.gitignore` により、`node_modules`、ユーザーデータベース、`.env` はGitHubへ追加されません。GitHub PagesだけではNode.js/WebSocketサーバーは実行できないため、アプリ本体はNode.js対応ホスティングにデプロイしてください。

## データと注意

- アカウント、投稿、コメント、フォロー、通知、DM、ログインセッションは `data.json` に保存されます。パスワードはscryptでハッシュ化し、端末には保存しません。「この端末でログイン状態を保持」を選ぶと、HttpOnlyのログインCookieを30日間端末に保存します。サーバー側にはCookieのハッシュを保存します。
- `data.json` はサーバーのローカルファイルです。複数台構成や高トラフィック運用、確実なバックアップが必要な場合は、PostgreSQLなどのデータベース、レート制限、メール確認、パスワードリセット、モデレーションを追加してください。
- デプロイ先が再起動時にローカルファイルを消去する場合は、Persistent Diskを `DATA_DIR` に指定するか、永続データベースに切り替えてください。
- HTTPSの公開URLを使い、`data.json` と環境変数を公開リポジトリへ登録しないでください。
