# Changelog

## [0.33.0](https://github.com/khiops/lasterm/compare/v0.32.0...v0.33.0) (2027-01-01)


### Features

* **web:** hide the host rail and the terminal list with a button ([#1564](https://github.com/khiops/lasterm/issues/1564)) ([f01cc59](https://github.com/khiops/lasterm/commit/f01cc5909ae18361b24363b6d18207da6af37fe3)), refs [#1560](https://github.com/khiops/lasterm/issues/1560)
* **web:** remote access in the settings page Devices ([#1561](https://github.com/khiops/lasterm/issues/1561)) ([6a78957](https://github.com/khiops/lasterm/commit/6a7895749d566541c006de54ca22be7d858913be))


### Bug Fixes

* **web:** notice a connection that went silent, and say what may be lost ([#1563](https://github.com/khiops/lasterm/issues/1563)) ([1deece0](https://github.com/khiops/lasterm/commit/1deece0cff9340f0da95779b13cd06d9ec7656b3)), refs [#1562](https://github.com/khiops/lasterm/issues/1562)


### Documentation

* **store:** announce in the next release what 0.32.0 did not ([#1568](https://github.com/khiops/lasterm/issues/1568)) ([9315d8b](https://github.com/khiops/lasterm/commit/9315d8b4a8927de5d5a735f856040dd6e04fd66f))

## [0.32.0](https://github.com/khiops/lasterm/compare/v0.31.2...v0.32.0) (2027-01-01)


### Features

* **hub:** reach Lasterm from another device through a private network or a proxy ([#1547](https://github.com/khiops/lasterm/issues/1547)) ([cdbe9b8](https://github.com/khiops/lasterm/commit/cdbe9b8414053d2459fd0b6c8c4af32c0d6d19a8))
* list the connected devices, and disconnect or remove them ([#1530](https://github.com/khiops/lasterm/issues/1530)) ([fa22df7](https://github.com/khiops/lasterm/commit/fa22df7591e506dcc31ef2b57590057e94c26a76))


### Bug Fixes

* **deps:** update minimatch to a patched version ([#1545](https://github.com/khiops/lasterm/issues/1545)) ([1d4d291](https://github.com/khiops/lasterm/commit/1d4d291d731f41e1c170c3b3e6133bcc587d4336))
* **desktop:** keep the logs and agent file dialogs in front of the window ([#1538](https://github.com/khiops/lasterm/issues/1538)) ([33f37e8](https://github.com/khiops/lasterm/commit/33f37e87c23ba958bd6166dbff534d7c6788866b)), refs [#1448](https://github.com/khiops/lasterm/issues/1448)
* **hub:** leave the agent alone once the hub stops ([#1549](https://github.com/khiops/lasterm/issues/1549)) ([562c986](https://github.com/khiops/lasterm/commit/562c98688a27cfa5813bb5c94339256f93bda7c5)), refs [#1415](https://github.com/khiops/lasterm/issues/1415)
* save the command settings of a terminal on the default shell ([#1540](https://github.com/khiops/lasterm/issues/1540)) ([d83a91c](https://github.com/khiops/lasterm/commit/d83a91c3fc7b81f85790154a2e996f4a63215e47)), refs [#1497](https://github.com/khiops/lasterm/issues/1497)
* **web:** say why files let go on a terminal are refused ([#1539](https://github.com/khiops/lasterm/issues/1539)) ([4d9d38d](https://github.com/khiops/lasterm/commit/4d9d38d54f472549433337a0b5b544b4997b86ed)), refs [#1468](https://github.com/khiops/lasterm/issues/1468)


### Tests

* list only the files that a silent run waits for ([#1555](https://github.com/khiops/lasterm/issues/1555)) ([21f4704](https://github.com/khiops/lasterm/commit/21f47046ff8240ca6b5db93d5bb6718af839e689)), refs [#1478](https://github.com/khiops/lasterm/issues/1478)
* say what a silent run waits for, and why the Vite proxy failed ([#1551](https://github.com/khiops/lasterm/issues/1551)) ([14783c7](https://github.com/khiops/lasterm/commit/14783c7231c2989ebf70aaa6d6f20d0901a4ff58)), refs [#1478](https://github.com/khiops/lasterm/issues/1478)
* wait for what three unsteady tests depend on ([#1550](https://github.com/khiops/lasterm/issues/1550)) ([d9ef5e2](https://github.com/khiops/lasterm/commit/d9ef5e25e1d23d217e4e17a35a0ac7ea4121c60b)), refs [#1508](https://github.com/khiops/lasterm/issues/1508) [#1464](https://github.com/khiops/lasterm/issues/1464) [#1548](https://github.com/khiops/lasterm/issues/1548)
* **web:** leave no setting to save after the tests ([#1553](https://github.com/khiops/lasterm/issues/1553)) ([93f2524](https://github.com/khiops/lasterm/commit/93f25244a69873d44aee7b55c1f60c063d96e944)), refs [#1552](https://github.com/khiops/lasterm/issues/1552)


### Documentation

* published releases are immutable ([#1546](https://github.com/khiops/lasterm/issues/1546)) ([1a82331](https://github.com/khiops/lasterm/commit/1a823315844ea9cdcdc6f59c86c82eb30cf09ba1))


### CI/CD

* attach build provenance to release files ([#1543](https://github.com/khiops/lasterm/issues/1543)) ([a6396b2](https://github.com/khiops/lasterm/commit/a6396b23f7bc7718d38a529272695638fdac8d35))
* read the published Store version from the public catalog ([#1542](https://github.com/khiops/lasterm/issues/1542)) ([90a387b](https://github.com/khiops/lasterm/commit/90a387bdfb742837ce0b2c74af3eb034085ea315))
* run Microsoft Store jobs in a protected environment ([#1544](https://github.com/khiops/lasterm/issues/1544)) ([94dc827](https://github.com/khiops/lasterm/commit/94dc8272741a042022c501772f22e345acb89d20))

## [0.31.2](https://github.com/khiops/lasterm/compare/v0.31.1...v0.31.2) (2026-12-27)


### Bug Fixes

* **desktop:** show Mica and Acrylic instead of a white film ([#1528](https://github.com/khiops/lasterm/issues/1528)) ([f30b56f](https://github.com/khiops/lasterm/commit/f30b56fce06f3747329ef795672d0d8397a8be53)), closes [#1527](https://github.com/khiops/lasterm/issues/1527)

## [0.31.1](https://github.com/khiops/lasterm/compare/v0.31.0...v0.31.1) (2026-12-26)


### Bug Fixes

* **hub,web:** the late end of an earlier attempt changes nothing for a file sent again ([#1523](https://github.com/khiops/lasterm/issues/1523)) ([452cad2](https://github.com/khiops/lasterm/commit/452cad2913e6fe89adfb0b1b1e168582cc715ec1)), closes [#1494](https://github.com/khiops/lasterm/issues/1494)
* **hub:** an upload keeps to its own terminal and to one window at a time ([#1512](https://github.com/khiops/lasterm/issues/1512)) ([fdde474](https://github.com/khiops/lasterm/commit/fdde4747c6e486c2c87000564e32df81d9813f23)), closes [#1493](https://github.com/khiops/lasterm/issues/1493)
* **hub:** answer each resume that fails, also for the same reason ([#1518](https://github.com/khiops/lasterm/issues/1518)) ([633cf67](https://github.com/khiops/lasterm/commit/633cf6750f6f58e866a4935dea1ca7ab95b6935f)), closes [#1515](https://github.com/khiops/lasterm/issues/1515)
* **hub:** tell the window at once when an error stops a file being sent ([#1521](https://github.com/khiops/lasterm/issues/1521)) ([6bbbe4d](https://github.com/khiops/lasterm/commit/6bbbe4dcb23e23b0dc1eaa48454911ea0a5511df)), closes [#1520](https://github.com/khiops/lasterm/issues/1520)
* **web:** offer Retry for a failed empty upload folder ([#1506](https://github.com/khiops/lasterm/issues/1506)) ([1625f81](https://github.com/khiops/lasterm/commit/1625f8180757659f027e84448bed798ae2a4c3f3)), closes [#1470](https://github.com/khiops/lasterm/issues/1470)
* **web:** say who has write access when an upload is refused or waits ([#1511](https://github.com/khiops/lasterm/issues/1511)) ([d39f8f2](https://github.com/khiops/lasterm/commit/d39f8f250bed9de12fae748f7627410abeb97b4a)), closes [#1510](https://github.com/khiops/lasterm/issues/1510) [#1399](https://github.com/khiops/lasterm/issues/1399)

## [0.31.0](https://github.com/khiops/lasterm/compare/v0.30.0...v0.31.0) (2026-12-25)


### Features

* **desktop:** download folders in the shell, with pause and resume ([#1397](https://github.com/khiops/lasterm/issues/1397)) ([dd90e14](https://github.com/khiops/lasterm/commit/dd90e1418d8b21450978e8453d83af121567abd5)), closes [#840](https://github.com/khiops/lasterm/issues/840)
* **hub:** give a browser several files and folders of a host as one archive ([#1393](https://github.com/khiops/lasterm/issues/1393)) ([dee833c](https://github.com/khiops/lasterm/commit/dee833cd7b1b0516f816e3f9cbedd7f3c8ffd7f0))
* **hub:** list a folder's whole tree, and hold its host for a download ([#1377](https://github.com/khiops/lasterm/issues/1377)) ([a9ebedf](https://github.com/khiops/lasterm/commit/a9ebedfae443d051c01ff311c3020b0cf41ef2ac)), closes [#1344](https://github.com/khiops/lasterm/issues/1344) [#840](https://github.com/khiops/lasterm/issues/840)
* **hub:** start a new installation on neutral themes that follow the system ([#1389](https://github.com/khiops/lasterm/issues/1389)) ([ca0fa45](https://github.com/khiops/lasterm/commit/ca0fa451eaa0b0393b7a775cb2c486f8585fa6cf))
* **web:** ask before clearing ended terminals and discarding every transfer ([#1480](https://github.com/khiops/lasterm/issues/1480)) ([c10b15e](https://github.com/khiops/lasterm/commit/c10b15ea9cac31844592976578cbd140604186fa)), closes [#1479](https://github.com/khiops/lasterm/issues/1479) [#1394](https://github.com/khiops/lasterm/issues/1394)
* **web:** download folders from the files panel, with pause and resume ([#1401](https://github.com/khiops/lasterm/issues/1401)) ([3479296](https://github.com/khiops/lasterm/commit/34792960486312acc983a1deccbb4f77d6b3bdf1))
* **web:** download several files and folders in a browser, as one archive ([#1449](https://github.com/khiops/lasterm/issues/1449)) ([4ef2893](https://github.com/khiops/lasterm/commit/4ef28937e5c4d8f155bf46c25a94cfd0b55b594f))
* **web:** draw every dialog and notice in the calm look ([#1421](https://github.com/khiops/lasterm/issues/1421)) ([cf5540f](https://github.com/khiops/lasterm/commit/cf5540f18635371fd61b776f086af8b83d34000a))
* **web:** let Settings open in the centre of the window ([#1391](https://github.com/khiops/lasterm/issues/1391)) ([84312d8](https://github.com/khiops/lasterm/commit/84312d8a2304e903d283da6ee4ce7676a20a92fd)), closes [#1390](https://github.com/khiops/lasterm/issues/1390)
* **web:** one calm look for the window ([#1403](https://github.com/khiops/lasterm/issues/1403)) ([57b1fed](https://github.com/khiops/lasterm/commit/57b1fed9001f7aed2955f9c003fe6474df195967))
* **web:** one dialog frame, one menu, calm controls, and a pairing screen that follows the system ([#1408](https://github.com/khiops/lasterm/issues/1408)) ([fcd57bb](https://github.com/khiops/lasterm/commit/fcd57bb8598b30735fd45208378bbb115cd9acf6))
* **web:** one menu for hosts, tabs, terminals, their groups and profiles ([#1422](https://github.com/khiops/lasterm/issues/1422)) ([c48cbc7](https://github.com/khiops/lasterm/commit/c48cbc7c45bec07006fd357990459015a9885e92))
* **web:** the cards of the files panel take the calm look ([#1467](https://github.com/khiops/lasterm/issues/1467)) ([09e18ce](https://github.com/khiops/lasterm/commit/09e18ce6b8cae75201197b6e3fd64293544d4d38))
* **web:** the hosts' forms take the calm look ([#1420](https://github.com/khiops/lasterm/issues/1420)) ([5b869cf](https://github.com/khiops/lasterm/commit/5b869cf6d17f8c7a1d58078b1356177c45e3d735))
* **web:** the list and header of the files panel take the calm look ([#1454](https://github.com/khiops/lasterm/issues/1454)) ([7bc3807](https://github.com/khiops/lasterm/commit/7bc3807db6a41f39d102ae6db99e4044d7b14e21))
* **web:** the settings' frame, appearance and plain pages take the calm look ([#1445](https://github.com/khiops/lasterm/issues/1445)) ([3f84caa](https://github.com/khiops/lasterm/commit/3f84caa73c8fcd7ecf708bcc03b5fd7838458342))
* **web:** the settings' lists and tools take the shared look ([#1425](https://github.com/khiops/lasterm/issues/1425)) ([18c8213](https://github.com/khiops/lasterm/commit/18c8213899dbbc2f681599829f89d7c6b90c305f))
* **web:** the transfers of the files panel take the calm look ([#1443](https://github.com/khiops/lasterm/issues/1443)) ([be653ee](https://github.com/khiops/lasterm/commit/be653ee9c743774277dcee0e8df6363f1e86ecc1))


### Bug Fixes

* **agent:** wait out a failed query on a terminated daemon ([#1437](https://github.com/khiops/lasterm/issues/1437)) ([353b749](https://github.com/khiops/lasterm/commit/353b7490cd61d76aa9be849b02212b4d77f12d7b)), closes [#1256](https://github.com/khiops/lasterm/issues/1256)
* ask before an edited theme replaces another one ([#1469](https://github.com/khiops/lasterm/issues/1469)) ([2db7b94](https://github.com/khiops/lasterm/commit/2db7b94b2857869b32ad9b6d99b5dd732988ccb0)), closes [#1452](https://github.com/khiops/lasterm/issues/1452)
* **desktop:** upload a folder of thousands of files ([#1472](https://github.com/khiops/lasterm/issues/1472)) ([f825784](https://github.com/khiops/lasterm/commit/f825784540180aac12570e8f0e528fb7e4b87d89)), closes [#1459](https://github.com/khiops/lasterm/issues/1459)
* **hub:** bound the size of the messages it reads ([#1444](https://github.com/khiops/lasterm/issues/1444)) ([8f25311](https://github.com/khiops/lasterm/commit/8f253115d5ab649af7f788b941a5f87f8559a6b7))
* leave a cancelled file cancelled when a window reconnects ([#1501](https://github.com/khiops/lasterm/issues/1501)) ([57b0588](https://github.com/khiops/lasterm/commit/57b05887eb91e7db742356acf4b29037db9a8d18))
* retrying what failed leaves the cancelled files alone ([#1458](https://github.com/khiops/lasterm/issues/1458)) ([22fb0ac](https://github.com/khiops/lasterm/commit/22fb0acdcd06893573a88cc60675e84d5bbbf480)), closes [#1447](https://github.com/khiops/lasterm/issues/1447)
* **web,hub:** keep the theme shown when "follow the system" is switched off ([#1395](https://github.com/khiops/lasterm/issues/1395)) ([a47d3d7](https://github.com/khiops/lasterm/commit/a47d3d78306bc15b3f9feeb3c6430c23ed53431e))
* **web:** a tab's menu acts on its own tab, host and the tabs in view ([#1489](https://github.com/khiops/lasterm/issues/1489)) ([b6f49fb](https://github.com/khiops/lasterm/commit/b6f49fb3b1e4f0d729dbe707cb1aec936a934a4b)), closes [#1429](https://github.com/khiops/lasterm/issues/1429) [#1435](https://github.com/khiops/lasterm/issues/1435) [#1436](https://github.com/khiops/lasterm/issues/1436) [#1440](https://github.com/khiops/lasterm/issues/1440)
* **web:** act on the terminal of the active pane ([#1381](https://github.com/khiops/lasterm/issues/1381)) ([43581ca](https://github.com/khiops/lasterm/commit/43581ca0ce6c7e2b6dc3b8eb87b034bf5ffe635f))
* **web:** an upload goes on by itself after a short cut ([#1505](https://github.com/khiops/lasterm/issues/1505)) ([a040a1d](https://github.com/khiops/lasterm/commit/a040a1d7610bab1e9ae0dea22fcb92ded56f1083)), closes [#1462](https://github.com/khiops/lasterm/issues/1462)
* **web:** ask again for the confirmation when the files to import change ([#1442](https://github.com/khiops/lasterm/issues/1442)) ([fce7aed](https://github.com/khiops/lasterm/commit/fce7aede668c5e2d028a7bda78340742eb52e411))
* **web:** give About the keyboard, and give it back on closing ([#1428](https://github.com/khiops/lasterm/issues/1428)) ([56ce48e](https://github.com/khiops/lasterm/commit/56ce48e849d9eac8ea79e638dace228b92a68b81)), closes [#1409](https://github.com/khiops/lasterm/issues/1409)
* **web:** give the keyboard back after a click outside the settings ([#1427](https://github.com/khiops/lasterm/issues/1427)) ([c27687b](https://github.com/khiops/lasterm/commit/c27687b87f0f378ba6b73d39c84b3c362288ea39)), closes [#1405](https://github.com/khiops/lasterm/issues/1405)
* **web:** give the keyboard one place to go back to ([#1450](https://github.com/khiops/lasterm/issues/1450)) ([9cfc2fe](https://github.com/khiops/lasterm/commit/9cfc2fe32ea86437bc7fa2f87f467bd2dee7f476)), closes [#1398](https://github.com/khiops/lasterm/issues/1398) [#1416](https://github.com/khiops/lasterm/issues/1416) [#1441](https://github.com/khiops/lasterm/issues/1441)
* **web:** keep one connection to the hub after a drop ([#1490](https://github.com/khiops/lasterm/issues/1490)) ([c982b88](https://github.com/khiops/lasterm/commit/c982b88874106bef0a23c72bcbf44a0c9ec76fd7)), closes [#1466](https://github.com/khiops/lasterm/issues/1466)
* **web:** keep the desktop reconnecting after a refused Retry ([#1499](https://github.com/khiops/lasterm/issues/1499)) ([2409915](https://github.com/khiops/lasterm/commit/24099153762de824577bf648e55a25abd236a439)), closes [#1492](https://github.com/khiops/lasterm/issues/1492)
* **web:** keep the Files panel's list, path and words right ([#1485](https://github.com/khiops/lasterm/issues/1485)) ([d3108c4](https://github.com/khiops/lasterm/commit/d3108c497e06a652829f041b8a8a89864646df3d)), closes [#1481](https://github.com/khiops/lasterm/issues/1481) [#1482](https://github.com/khiops/lasterm/issues/1482) [#1483](https://github.com/khiops/lasterm/issues/1483) [#1484](https://github.com/khiops/lasterm/issues/1484) [#1488](https://github.com/khiops/lasterm/issues/1488)
* **web:** keep the keyboard in the question that deletes a host ([#1473](https://github.com/khiops/lasterm/issues/1473)) ([0e58fb0](https://github.com/khiops/lasterm/commit/0e58fb0d2b9376f4e60b01f929cdc6c3d4d1949d)), closes [#1463](https://github.com/khiops/lasterm/issues/1463)
* **web:** keep the own theme of the terminal in front ([#1388](https://github.com/khiops/lasterm/issues/1388)) ([6c63f3c](https://github.com/khiops/lasterm/commit/6c63f3ca33a10ecdc312e1b03ba3a825d395275e))
* **web:** report the reachable files panel width in aria-valuemax ([#1491](https://github.com/khiops/lasterm/issues/1491)) ([d22f7bc](https://github.com/khiops/lasterm/commit/d22f7bcadc051029f0c35b7bc3511f712d0c601d)), closes [#1476](https://github.com/khiops/lasterm/issues/1476)
* **web:** the questions of Close Others and Close All count tabs ([#1504](https://github.com/khiops/lasterm/issues/1504)) ([bf669fb](https://github.com/khiops/lasterm/commit/bf669fb454bc1ab0f6c9e305d961fe2f448a617a)), closes [#1495](https://github.com/khiops/lasterm/issues/1495)


### Refactoring

* **web:** drop the theme variables and dialog styles nothing reads ([#1477](https://github.com/khiops/lasterm/issues/1477)) ([e9e303d](https://github.com/khiops/lasterm/commit/e9e303d253dfa16e5a672a03f2abb170af72ac3a)), closes [#1378](https://github.com/khiops/lasterm/issues/1378)


### Tests

* **root:** steady the detailed-log, agent output and files panel tests ([#1465](https://github.com/khiops/lasterm/issues/1465)) ([19c8154](https://github.com/khiops/lasterm/commit/19c8154785e0e538495ba1a3fc1091840453a0be)), closes [#1406](https://github.com/khiops/lasterm/issues/1406) [#1380](https://github.com/khiops/lasterm/issues/1380) [#1446](https://github.com/khiops/lasterm/issues/1446)
* **root:** steady the SSH read, pairing and recordings tests ([#1453](https://github.com/khiops/lasterm/issues/1453)) ([5d6823d](https://github.com/khiops/lasterm/commit/5d6823d84e34b6e69523faea3f5cc660bff0bd58))
* **root:** wait for the event in the detailed logging tests ([#1404](https://github.com/khiops/lasterm/issues/1404)) ([3495e02](https://github.com/khiops/lasterm/commit/3495e02d2521ffae74e2b9690367bd5d73bf6336))


### Documentation

* take the shipped entries off the roadmap ([#1375](https://github.com/khiops/lasterm/issues/1375)) ([d62e8f6](https://github.com/khiops/lasterm/commit/d62e8f6fe1adeab06c2d79b1f53262ea325f7099))

## [0.30.0](https://github.com/khiops/lasterm/compare/v0.29.2...v0.30.0) (2026-12-23)


### Features

* **agent:** turn detailed logging on and off while running ([#1357](https://github.com/khiops/lasterm/issues/1357)) ([7c2e5a9](https://github.com/khiops/lasterm/commit/7c2e5a9d6811187bb14dd9fc25448a51b46c8aa9)), closes [#1339](https://github.com/khiops/lasterm/issues/1339)
* **hub:** download the logs of a machine as one archive ([#1366](https://github.com/khiops/lasterm/issues/1366)) ([841e16d](https://github.com/khiops/lasterm/commit/841e16d747df53e20d9db53550268f7c8e1bc412)), closes [#1339](https://github.com/khiops/lasterm/issues/1339)
* **hub:** turn detailed logging on per machine, for 24 hours ([#1361](https://github.com/khiops/lasterm/issues/1361)) ([5c85f98](https://github.com/khiops/lasterm/commit/5c85f98c41333f1a0b330e5a7f5050deda5b77e2)), closes [#1362](https://github.com/khiops/lasterm/issues/1362) [#1339](https://github.com/khiops/lasterm/issues/1339)
* **web,desktop:** download a machine's logs from Settings › Logs ([#1368](https://github.com/khiops/lasterm/issues/1368)) ([eaf73ed](https://github.com/khiops/lasterm/commit/eaf73ed55719d806731f87d884773fd781c8785a)), closes [#1339](https://github.com/khiops/lasterm/issues/1339)
* **web,hub:** turn the files panel and file transfer on for everyone ([#1374](https://github.com/khiops/lasterm/issues/1374)) ([f869c12](https://github.com/khiops/lasterm/commit/f869c128811ce0a4b953aeeebff653b682f40171))
* **web:** add a Logs page to Settings, with a switch per machine ([#1365](https://github.com/khiops/lasterm/issues/1365)) ([47c093d](https://github.com/khiops/lasterm/commit/47c093d2fae93f9c000af226c2d0c6ad362b1122)), closes [#1339](https://github.com/khiops/lasterm/issues/1339)


### Bug Fixes

* **agent:** pass Windows arguments that end with a backslash intact ([#1370](https://github.com/khiops/lasterm/issues/1370)) ([11d3da0](https://github.com/khiops/lasterm/commit/11d3da0f8543e3369ce17c85d584d16bdae59e94))
* **hub,web:** correct interface texts in the other display languages ([#1369](https://github.com/khiops/lasterm/issues/1369)) ([dad6206](https://github.com/khiops/lasterm/commit/dad62069937f13085c1333883a97fcea969eec92))
* **hub:** let go of each uploaded chunk once it is written ([#1373](https://github.com/khiops/lasterm/issues/1373)) ([fc60041](https://github.com/khiops/lasterm/commit/fc6004132d41648a7459764451fea967578cf5d1)), closes [#1372](https://github.com/khiops/lasterm/issues/1372)
* **web:** compare a resumed file with the version the hub is receiving ([#1355](https://github.com/khiops/lasterm/issues/1355)) ([e0f144f](https://github.com/khiops/lasterm/commit/e0f144ffb7b4920857a1b57e990deeded5fafee6)), closes [#1353](https://github.com/khiops/lasterm/issues/1353)
* **web:** follow the display language for every text and size left in English ([#1351](https://github.com/khiops/lasterm/issues/1351)) ([7b4063a](https://github.com/khiops/lasterm/commit/7b4063ad3c28c22492a84fc580a3538f3afbbe58)), closes [#1349](https://github.com/khiops/lasterm/issues/1349)
* **web:** promise to resume an upload only when the hub will join it ([#1354](https://github.com/khiops/lasterm/issues/1354)) ([cb7b315](https://github.com/khiops/lasterm/commit/cb7b315fce4c39c9c5099fcb59d1ff6c352a7deb)), closes [#1350](https://github.com/khiops/lasterm/issues/1350)
* **web:** show the time of a changed file's versions when the day is the same ([#1356](https://github.com/khiops/lasterm/issues/1356)) ([4ea0cb7](https://github.com/khiops/lasterm/commit/4ea0cb7ac98977511b5f1788823bd13088849101))


### Tests

* **hub:** check a first output's content, not its millisecond ([#1360](https://github.com/khiops/lasterm/issues/1360)) ([244ea3d](https://github.com/khiops/lasterm/commit/244ea3dcd88d8d84f7a5bd519473d4045bc1d354))
* stop two tests from failing on a slow machine ([#1367](https://github.com/khiops/lasterm/issues/1367)) ([612517e](https://github.com/khiops/lasterm/commit/612517ead4f0a50ef1a63e064c1f4e7869ebc70d))


### Documentation

* **store:** write the What's new for people who do not program ([#1371](https://github.com/khiops/lasterm/issues/1371)) ([40ffa9b](https://github.com/khiops/lasterm/commit/40ffa9b6d8d5afdd2350bb1d3a381ee06b32be22))

## [0.29.2](https://github.com/khiops/lasterm/compare/v0.29.1...v0.29.2) (2026-12-22)


### Bug Fixes

* **agent:** open several terminals with the Store PowerShell 7 ([#1348](https://github.com/khiops/lasterm/issues/1348)) ([1dd0808](https://github.com/khiops/lasterm/commit/1dd08080abcc270144a26ea4e43e40e39e6b6251)), closes [#1325](https://github.com/khiops/lasterm/issues/1325)


### Documentation

* replace the MVP plan with the current roadmap ([#1341](https://github.com/khiops/lasterm/issues/1341)) ([7e1a334](https://github.com/khiops/lasterm/commit/7e1a334073a4c258b49e204e00f2ec39bea1df89))

## [0.29.1](https://github.com/khiops/lasterm/compare/v0.29.0...v0.29.1) (2026-12-22)


### Bug Fixes

* **agent:** record both Windows terminal launch attempts ([#1327](https://github.com/khiops/lasterm/issues/1327)) ([9eeb912](https://github.com/khiops/lasterm/commit/9eeb91215ce1601e828eaf74d175c413b6ab65fa))
* **deps:** update npm packages with open advisories ([#1335](https://github.com/khiops/lasterm/issues/1335)) ([478d82d](https://github.com/khiops/lasterm/commit/478d82dbe91ca357fed7c64e38bc7c9325ddf06b))
* keep frame contents, refused addresses and elevation commands out of the logs ([#1338](https://github.com/khiops/lasterm/issues/1338)) ([20d9056](https://github.com/khiops/lasterm/commit/20d90564fc100a9552be93215bb4981328e4ea03))


### Tests

* **web:** wait for Settings update dialog readiness ([#1323](https://github.com/khiops/lasterm/issues/1323)) ([778b347](https://github.com/khiops/lasterm/commit/778b3472ff9cc59368de7cc5994671b8cb061068)), closes [#1321](https://github.com/khiops/lasterm/issues/1321)


### Documentation

* **store:** publish the listing and its notes in the seven display languages ([#1334](https://github.com/khiops/lasterm/issues/1334)) ([ee9c5a8](https://github.com/khiops/lasterm/commit/ee9c5a821b8c0691b72674054f472568c1331618))
* troubleshoot Microsoft Store PowerShell launch failures ([#1326](https://github.com/khiops/lasterm/issues/1326)) ([b2750a4](https://github.com/khiops/lasterm/commit/b2750a40fb3e5206c9ad74012b08f3b3b0ff0731))

## [0.29.0](https://github.com/khiops/lasterm/compare/v0.28.0...v0.29.0) (2026-12-11)


### Features

* **desktop:** detect published Microsoft Store versions ([#1317](https://github.com/khiops/lasterm/issues/1317)) ([b79cfe0](https://github.com/khiops/lasterm/commit/b79cfe039ba98fd2b20184c105d2924d7cfd15ab)), closes [#1316](https://github.com/khiops/lasterm/issues/1316)


### Bug Fixes

* **store:** verify package identity when the family is omitted ([#1319](https://github.com/khiops/lasterm/issues/1319)) ([092a1d1](https://github.com/khiops/lasterm/commit/092a1d11fc9b44beffbad4f711860992af869b80)), closes [#1318](https://github.com/khiops/lasterm/issues/1318)


### Documentation

* **store:** add Whats new for published version notices ([#1320](https://github.com/khiops/lasterm/issues/1320)) ([a6eae0d](https://github.com/khiops/lasterm/commit/a6eae0d4a540d2bb9541c5cecb02acf1b48921b3))


### CI/CD

* **release:** preserve unavailable Store markets ([#1315](https://github.com/khiops/lasterm/issues/1315)) ([9e4060a](https://github.com/khiops/lasterm/commit/9e4060aa5775d99ab4d90cbb60071d8dd3bc2f68)), closes [#1312](https://github.com/khiops/lasterm/issues/1312)
* **release:** recover uploaded Microsoft Store drafts ([#1313](https://github.com/khiops/lasterm/issues/1313)) ([11a5b05](https://github.com/khiops/lasterm/commit/11a5b05392b3503098a743e969942328f1b1c662)), closes [#1312](https://github.com/khiops/lasterm/issues/1312)

## [0.28.0](https://github.com/khiops/lasterm/compare/v0.27.3...v0.28.0) (2026-12-10)


### Features

* **desktop:** extend File Explorer launch actions ([#1310](https://github.com/khiops/lasterm/issues/1310)) ([1de6b11](https://github.com/khiops/lasterm/commit/1de6b112ceeb3aa8af6b779e42aee696db4b83a6))
* **i18n:** add a display language selector and seven locales ([#1295](https://github.com/khiops/lasterm/issues/1295)) ([316a98b](https://github.com/khiops/lasterm/commit/316a98ba81b97a857a1733a609432f3097267dcb))
* make application shortcuts configurable ([#1309](https://github.com/khiops/lasterm/issues/1309)) ([f1b4020](https://github.com/khiops/lasterm/commit/f1b4020669c754e69c9e18fc6901089db948699f))


### Bug Fixes

* **ssh:** bound buffered command replies ([093f1a1](https://github.com/khiops/lasterm/commit/093f1a198fdef46bb98dc6c6c90712e0c5988ddf))
* **ssh:** explain the Store-only agent update refusal ([#1305](https://github.com/khiops/lasterm/issues/1305)) ([aa45100](https://github.com/khiops/lasterm/commit/aa451001cdf13a9cadda1e09830d72dc8e3da334))
* **ssh:** reconnect to a retained daemon after a hub upgrade ([f937cde](https://github.com/khiops/lasterm/commit/f937cded3cd8a8249853160cfc5144946ea5e231))
* **web:** preserve dotted cache paths in agent deploy dialog ([#1296](https://github.com/khiops/lasterm/issues/1296)) ([dfded8e](https://github.com/khiops/lasterm/commit/dfded8e3a992f679059363a746e432264ac2d5d7))


### Tests

* **hub:** isolate the simulated Windows host architecture ([#1300](https://github.com/khiops/lasterm/issues/1300)) ([57d9317](https://github.com/khiops/lasterm/commit/57d931738285f2900d9c772bdccc6372caee0f56))


### Documentation

* **ssh:** summarize remote platforms and agent deployment ([#1307](https://github.com/khiops/lasterm/issues/1307)) ([4bfcfac](https://github.com/khiops/lasterm/commit/4bfcfacf53bdf3ad851379b8bae63b6fbf0359f7))

## [0.27.3](https://github.com/khiops/lasterm/compare/v0.27.2...v0.27.3) (2026-12-07)


### Bug Fixes

* **desktop:** show the latest published version in the update dialog and ask before opening the Microsoft Store and requesting to quit ([#1289](https://github.com/khiops/lasterm/pull/1289)) ([51a8bb7](https://github.com/khiops/lasterm/commit/51a8bb753bca030ca171d1e9eae9135d04b06f07))

### Documentation

* showcase Lasterm features and move developer guidance ([#1291](https://github.com/khiops/lasterm/issues/1291)) ([3af7fd7](https://github.com/khiops/lasterm/commit/3af7fd76e0317be96a4e4361c3dc1e4faad8bb22))

## [0.27.2](https://github.com/khiops/lasterm/compare/v0.27.1...v0.27.2) (2026-12-06)


### Bug Fixes

* **ssh:** read POSIX agent replies after shell startup output ([#1280](https://github.com/khiops/lasterm/issues/1280)) ([85a7e3d](https://github.com/khiops/lasterm/commit/85a7e3d1cbd8bb85edfdb21e3e24c151f6b4943a)), closes [#1279](https://github.com/khiops/lasterm/issues/1279)
* **ssh:** start a replacement agent when Connect or Reconnect confirms the agent is gone on the same Linux host, and keep the previous terminal output available ([#1284](https://github.com/khiops/lasterm/pull/1284)), closes [#1282](https://github.com/khiops/lasterm/issues/1282)
* **ssh:** let users recover saved Linux SSH hosts from earlier versions by confirming the start of an agent on a private socket, with the old terminal output still available ([#1286](https://github.com/khiops/lasterm/pull/1286)), closes [#1285](https://github.com/khiops/lasterm/issues/1285)

## [0.27.1](https://github.com/khiops/lasterm/compare/v0.27.0...v0.27.1) (2026-12-04)


### Bug Fixes

* **desktop:** leave Store update offers unnumbered ([1c6152e](https://github.com/khiops/lasterm/commit/1c6152e54e2ef853b34cc93c237f6cd9a277d92f))
* **desktop:** show terminal and editor actions in Windows context menus ([#1276](https://github.com/khiops/lasterm/pull/1276))
* **desktop:** paste from the terminal menu without a WebView2 permission prompt ([#1278](https://github.com/khiops/lasterm/pull/1278))
* **hub:** preserve SSH reconnect budget during daemon inventory ([b00c979](https://github.com/khiops/lasterm/commit/b00c9792832915414869d8f1ab3c4ba35c5b5ada))
* **hub:** replace pending daemon inventory on explicit reconnect ([7e405c8](https://github.com/khiops/lasterm/commit/7e405c81b5357b0f4aecc2cc77703c3ae7d06bd3))
* **hub:** record ended terminals once storage recovers after daemon inventory ([#1273](https://github.com/khiops/lasterm/pull/1273))

## [0.27.0](https://github.com/khiops/lasterm/compare/v0.26.0...v0.27.0) (2026-12-03)


### Features

* manage local SSH port forwarding per host ([e1aa2e0](https://github.com/khiops/lasterm/commit/e1aa2e0a84bf813129ef77b20e7ea3948c95aba4))


### Bug Fixes

* **hub:** ask about the agent binary on the dial that follows a host-key answer ([260b636](https://github.com/khiops/lasterm/commit/260b636a7333ab359ff84c1b046082d45cf728ac)), closes [#1231](https://github.com/khiops/lasterm/issues/1231)
* **hub:** preserve daemon terminals after SSH reconnect timeout ([#1257](https://github.com/khiops/lasterm/issues/1257)) ([b0407bf](https://github.com/khiops/lasterm/commit/b0407bf9ceb93d87d5894bbd7d5bcfd42141aec6))
* **web:** disable Follow while the terminal is in a session on another host ([e9bd27d](https://github.com/khiops/lasterm/commit/e9bd27ddedcd96110a0277e5bb1ab201c9d979fc)), closes [#1196](https://github.com/khiops/lasterm/issues/1196)
* **web:** keep keyboard focus with the visible dialog ([#1232](https://github.com/khiops/lasterm/issues/1232)) ([3ee0347](https://github.com/khiops/lasterm/commit/3ee034756687c70da0b5be132f3a4b42efc86b32)), closes [#1220](https://github.com/khiops/lasterm/issues/1220)
* **web:** keep the tab just opened in front when its host comes into view ([3bcc368](https://github.com/khiops/lasterm/commit/3bcc368cddf717557d176dfd224d57823ef46c32)), closes [#1239](https://github.com/khiops/lasterm/issues/1239)
* **web:** preserve the foreground tab when a terminal starts behind it ([#1240](https://github.com/khiops/lasterm/issues/1240)) ([28697a9](https://github.com/khiops/lasterm/commit/28697a96e20e5e0fcf2c7cb5f2cc4f32915b28c2)), closes [#1238](https://github.com/khiops/lasterm/issues/1238)
* **web:** show remote agent approval when reconnecting from a retained terminal ([#1267](https://github.com/khiops/lasterm/issues/1267))

## [0.26.0](https://github.com/khiops/lasterm/compare/v0.25.0...v0.26.0) (2026-11-28)


### Features

* **desktop:** Open in lasterm from File Explorer's right-click menu ([#1242](https://github.com/khiops/lasterm/issues/1242)) ([142664d](https://github.com/khiops/lasterm/commit/142664d6d3e9c7b5093534239dd369b93c87b1d1))


### Documentation

* **root:** Store news line for Open in lasterm from File Explorer ([#1243](https://github.com/khiops/lasterm/issues/1243)) ([4f4d827](https://github.com/khiops/lasterm/commit/4f4d827fb2483c95465827f0a727b07c221afc84))

## [0.25.0](https://github.com/khiops/lasterm/compare/v0.24.0...v0.25.0) (2026-11-27)


### Features

* **desktop:** tell the Store app's user about a new version and open the Store ([#1218](https://github.com/khiops/lasterm/issues/1218)) ([f60aded](https://github.com/khiops/lasterm/commit/f60adedbd85f73ce4847af4fa8509dc345bb9d4c))


### Bug Fixes

* **hub:** keep a key trusted once for the saved host it was given for ([#1235](https://github.com/khiops/lasterm/issues/1235)) ([8a1732f](https://github.com/khiops/lasterm/commit/8a1732fab517c3e443aafb20e362261c1772bccf)), closes [#1228](https://github.com/khiops/lasterm/issues/1228)
* **hub:** Test Connection reads known_hosts as a session does ([#1224](https://github.com/khiops/lasterm/issues/1224)) ([6ad31e2](https://github.com/khiops/lasterm/commit/6ad31e2df099837bfae44716660f01ebf539d4d2)), closes [#1217](https://github.com/khiops/lasterm/issues/1217)
* **web:** leave the known_hosts checkbox as it was when its save fails ([#1226](https://github.com/khiops/lasterm/issues/1226)) ([4a8117b](https://github.com/khiops/lasterm/commit/4a8117b0bca448ae9dc04d333c20b4de866e3d2a)), closes [#1223](https://github.com/khiops/lasterm/issues/1223)


### Documentation

* **root:** add the Store news line for Test Connection and known_hosts ([#1225](https://github.com/khiops/lasterm/issues/1225)) ([4b9f15e](https://github.com/khiops/lasterm/commit/4b9f15e880e87aed36433f4ec3291547ac948337)), closes [#1217](https://github.com/khiops/lasterm/issues/1217)
* SECURITY.md 3.3 and 3.3b, SPEC.md, decisions.md, CONFIG_REFERENCE.md. ([8a1732f](https://github.com/khiops/lasterm/commit/8a1732fab517c3e443aafb20e362261c1772bccf))

## [0.24.0](https://github.com/khiops/lasterm/compare/v0.23.1...v0.24.0) (2026-11-26)


### Features

* **web:** column headers, resizable and sortable columns in the files panel ([#1213](https://github.com/khiops/lasterm/issues/1213)) ([0c69299](https://github.com/khiops/lasterm/commit/0c69299d2dad2b909e58d2cae61f7433a42887fd)), closes [#1209](https://github.com/khiops/lasterm/issues/1209)
* **web:** wider files panel and a maximize button ([#1211](https://github.com/khiops/lasterm/issues/1211)) ([625b001](https://github.com/khiops/lasterm/commit/625b001931fbbc0b8360852f77589c9f1f1fc55f))

## [0.23.1](https://github.com/khiops/lasterm/compare/v0.23.0...v0.23.1) (2026-11-25)


### Bug Fixes

* **web:** disable Follow where the terminal's directory cannot be known ([#1204](https://github.com/khiops/lasterm/issues/1204)) ([8f786df](https://github.com/khiops/lasterm/commit/8f786dfed52dbfdab7c17d627bc459a167dafdb2)), closes [#1196](https://github.com/khiops/lasterm/issues/1196)

## [0.23.0](https://github.com/khiops/lasterm/compare/v0.22.3...v0.23.0) (2026-11-24)


### Features

* **agent:** list a host's files with mode, owner and group ([#1203](https://github.com/khiops/lasterm/issues/1203)) ([91f47bb](https://github.com/khiops/lasterm/commit/91f47bb16db6ad2d174d6248a3919c4664a69640))
* **web:** show each entry's permissions in the files panel ([#1198](https://github.com/khiops/lasterm/issues/1198)) ([aec2b07](https://github.com/khiops/lasterm/commit/aec2b0734aa1f67eb596fa6847f32a87f61b4ad1)), closes [#1195](https://github.com/khiops/lasterm/issues/1195)
* **web:** show how many tabs are hidden beyond each edge of the tab bar ([#1202](https://github.com/khiops/lasterm/issues/1202)) ([628bfa7](https://github.com/khiops/lasterm/commit/628bfa765880d6801e51ccf407996c56fdbf8866))


### Bug Fixes

* **web:** shrink tabs to share the bar and hide its scrollbar ([#1197](https://github.com/khiops/lasterm/issues/1197)) ([1816dd2](https://github.com/khiops/lasterm/commit/1816dd267e2f33353c6847069776c493141f51d6)), closes [#1194](https://github.com/khiops/lasterm/issues/1194)

## [0.22.3](https://github.com/khiops/lasterm/compare/v0.22.2...v0.22.3) (2026-11-24)


### Bug Fixes

* **web:** give the confirmation dialog its keyboard and keep the host menu inside the window ([#1192](https://github.com/khiops/lasterm/issues/1192)) ([6e249ef](https://github.com/khiops/lasterm/commit/6e249efb4c65c39627682c0502a629a164395bb3))

## [0.22.2](https://github.com/khiops/lasterm/compare/v0.22.1...v0.22.2) (2026-11-24)


### Bug Fixes

* **web:** make the older-agent mark visible and move Update agent to the host menu ([#1186](https://github.com/khiops/lasterm/issues/1186)) ([e61d3f0](https://github.com/khiops/lasterm/commit/e61d3f090a0de966342598f63d3d5a84a75d4672))


### Documentation

* **root:** document background colours after a resize on Windows Server 2022 ([#1188](https://github.com/khiops/lasterm/issues/1188)) ([045a286](https://github.com/khiops/lasterm/commit/045a286c3ddcf6735888ea10510d7ea79df016b5)), closes [#1187](https://github.com/khiops/lasterm/issues/1187)

## [0.22.1](https://github.com/khiops/lasterm/compare/v0.22.0...v0.22.1) (2026-11-23)


### Bug Fixes

* **hub:** restart of a deleted terminal stays ended; restart resets stored titles ([#1178](https://github.com/khiops/lasterm/issues/1178)) ([bc68ba7](https://github.com/khiops/lasterm/commit/bc68ba7047b6a08be2e768693c1ce22ebbfda4a6)), closes [#1168](https://github.com/khiops/lasterm/issues/1168) [#1171](https://github.com/khiops/lasterm/issues/1171)
* **hub:** wait for a reconnect's daemon adoption before spawning, attaching or reconnecting ([#1179](https://github.com/khiops/lasterm/issues/1179)) ([0ddff06](https://github.com/khiops/lasterm/commit/0ddff06dcbff9e8062382a27aca3d20c637079a4)), closes [#1169](https://github.com/khiops/lasterm/issues/1169)
* **web:** cut tab and pane titles at the configured Max Title Length ([#1131](https://github.com/khiops/lasterm/issues/1131)) ([e3abf4c](https://github.com/khiops/lasterm/commit/e3abf4cca671342472c9bcf4e0ee8a2362a4719d)), closes [#1110](https://github.com/khiops/lasterm/issues/1110)
* **web:** make filled control text readable in every theme ([#1177](https://github.com/khiops/lasterm/issues/1177)) ([07876d5](https://github.com/khiops/lasterm/commit/07876d52ab687649c40ab6967469416e6de9db02)), closes [#1173](https://github.com/khiops/lasterm/issues/1173)


### Documentation

* **root:** add Store news for readable filled controls ([#1183](https://github.com/khiops/lasterm/issues/1183)) ([79d1541](https://github.com/khiops/lasterm/commit/79d15416b9bcd4667f0e3449d0d4044ea923f941))
* **store:** news for a terminal deleted during its restart and restart titles ([#1178](https://github.com/khiops/lasterm/issues/1178)) ([#1181](https://github.com/khiops/lasterm/issues/1181)) ([f5b4dfe](https://github.com/khiops/lasterm/commit/f5b4dfe3bfa0f2a64dffc0b9d5418e1e94021eee))
* **store:** news for Max Title Length cutting tab and terminal titles ([#1131](https://github.com/khiops/lasterm/issues/1131)) ([#1182](https://github.com/khiops/lasterm/issues/1182)) ([2959573](https://github.com/khiops/lasterm/commit/2959573a85d0369dadcb425fad91ff3be45d057f))

## [0.22.0](https://github.com/khiops/lasterm/compare/v0.21.1...v0.22.0) (2026-11-23)


### Features

* record a terminal, save it as an asciinema .cast and replay it ([#80](https://github.com/khiops/lasterm/issues/80)) ([#1139](https://github.com/khiops/lasterm/issues/1139)) ([1980add](https://github.com/khiops/lasterm/commit/1980add2dd881fb4bc934aac5a92ad3eb7cf66b2))


### Bug Fixes

* **agent:** keep a replaced shell's last frames before a restart's SPAWN_OK ([#1174](https://github.com/khiops/lasterm/issues/1174)) ([acc8427](https://github.com/khiops/lasterm/commit/acc84276f3dd28ba7290ab0bcce489a8a293b04b)), closes [#1121](https://github.com/khiops/lasterm/issues/1121)


### Documentation

* **root:** Store news for session recording ([#80](https://github.com/khiops/lasterm/issues/80)) ([#1164](https://github.com/khiops/lasterm/issues/1164)) ([1e79f43](https://github.com/khiops/lasterm/commit/1e79f43d384871726d39046bbd453fbc1e0db3b5))
* **store:** news for a restart showing the replaced shell's output ([#1175](https://github.com/khiops/lasterm/issues/1175)) ([26eb6e8](https://github.com/khiops/lasterm/commit/26eb6e87f72a810e9fdf3509eb513385d830b25b))

## [0.21.1](https://github.com/khiops/lasterm/compare/v0.21.0...v0.21.1) (2026-11-22)


### Bug Fixes

* **agent:** read a just-started cmd.exe's directory again before calling it unknown ([#1153](https://github.com/khiops/lasterm/issues/1153)) ([13a90f9](https://github.com/khiops/lasterm/commit/13a90f968e778fb06dbead4d547aa41873472395)), closes [#1136](https://github.com/khiops/lasterm/issues/1136)
* **agent:** recognise a deploy-renamed Windows daemon ([#1163](https://github.com/khiops/lasterm/issues/1163)) ([fabafcd](https://github.com/khiops/lasterm/commit/fabafcdf80c8ba6c95536928e9254a4cfc03acde)), closes [#1144](https://github.com/khiops/lasterm/issues/1144)
* **hub:** a SPAWN during a daemon adoption joins the acquisition ([#1167](https://github.com/khiops/lasterm/issues/1167)) ([9b86c2d](https://github.com/khiops/lasterm/commit/9b86c2db18c2c3caf4d624704a90535dc77cabb5)), closes [#1165](https://github.com/khiops/lasterm/issues/1165)
* **hub:** stop reconnecting after daemon AUTH refusal ([#1162](https://github.com/khiops/lasterm/issues/1162)) ([36c0e47](https://github.com/khiops/lasterm/commit/36c0e477aa13d601e8e24b32d76962559e314a7d)), closes [#1135](https://github.com/khiops/lasterm/issues/1135)
* **shared:** linear tag scan in sanitizeTitle, floor fractional maxLength ([#1166](https://github.com/khiops/lasterm/issues/1166)) ([40b535a](https://github.com/khiops/lasterm/commit/40b535a970cbf5466b3e8abebce4b8d89165d7ed)), closes [#1150](https://github.com/khiops/lasterm/issues/1150) [#1151](https://github.com/khiops/lasterm/issues/1151)


### Documentation

* **store:** news for a refusing agent no longer retried in a loop ([#1172](https://github.com/khiops/lasterm/issues/1172)) ([e205ef5](https://github.com/khiops/lasterm/commit/e205ef52e7a5333ed1e028da432eac5be5a25f37))
* **store:** news for a Windows host's previous agent stopping after an update ([#1170](https://github.com/khiops/lasterm/issues/1170)) ([c5cc7d2](https://github.com/khiops/lasterm/commit/c5cc7d2a0e12f233a59450123e6940922239501c))

## [0.21.0](https://github.com/khiops/lasterm/compare/v0.20.0...v0.21.0) (2026-11-22)


### Features

* **hub,web,desktop:** download a file from a terminal's host ([#840](https://github.com/khiops/lasterm/issues/840), phase A) ([#1138](https://github.com/khiops/lasterm/issues/1138)) ([d0de189](https://github.com/khiops/lasterm/commit/d0de18916014a64c56e19e6134132d1b9c2421e5))
* **hub:** keep a Windows host's daemon through the relay ([#755](https://github.com/khiops/lasterm/issues/755)) ([#1143](https://github.com/khiops/lasterm/issues/1143)) ([d9f4491](https://github.com/khiops/lasterm/commit/d9f44916d5f084a570c404e86307a82f9356f154))
* **hub:** reach a remote daemon through an exec-channel relay where socket forwarding is refused ([#755](https://github.com/khiops/lasterm/issues/755)) ([#1134](https://github.com/khiops/lasterm/issues/1134)) ([4cff9af](https://github.com/khiops/lasterm/commit/4cff9afd8cf75f77b2d2a464838fed72ffb0df78))


### Bug Fixes

* **agent,hub:** a live restart never shows the replaced shell's exit as the terminal's end ([#1120](https://github.com/khiops/lasterm/issues/1120)) ([e9a6066](https://github.com/khiops/lasterm/commit/e9a6066faad3a4556350e5e685b589830a6fd998))
* **hub,web:** the dead-channel purge spares a terminal being started and closes only confirmed tabs ([#1130](https://github.com/khiops/lasterm/issues/1130)) ([11cae16](https://github.com/khiops/lasterm/commit/11cae16c20ad78e9d4a751484cb5f3e849449747)), closes [#1117](https://github.com/khiops/lasterm/issues/1117) [#1118](https://github.com/khiops/lasterm/issues/1118) [#1119](https://github.com/khiops/lasterm/issues/1119)
* **hub:** a download over SSH commands finds its marker after an open prelude line ([#1155](https://github.com/khiops/lasterm/issues/1155)) ([#1156](https://github.com/khiops/lasterm/issues/1156)) ([f639ec7](https://github.com/khiops/lasterm/commit/f639ec71031c4efac7b3d28bf23c682de73407d7))
* **hub:** announce a revived channel's refreshed updated_at ([#1129](https://github.com/khiops/lasterm/issues/1129)) ([488b247](https://github.com/khiops/lasterm/commit/488b247abcb9f5c8c423e10c0ddbae11f8b9d4b2))
* **hub:** Replace's --stop fallback counts the connection closing as the stop ([#1127](https://github.com/khiops/lasterm/issues/1127)) ([ce06b01](https://github.com/khiops/lasterm/commit/ce06b013635d90da14bdf9cd956d008ba2431f03))
* **shared:** truncating a title no longer splits a surrogate pair ([#1149](https://github.com/khiops/lasterm/issues/1149)) ([86c59bc](https://github.com/khiops/lasterm/commit/86c59bca8adf38763334991eba2026aad364fbf5)), closes [#1147](https://github.com/khiops/lasterm/issues/1147)
* **web:** a channel created again during a list fetch keeps its own session and size ([#1115](https://github.com/khiops/lasterm/issues/1115)) ([4edd39e](https://github.com/khiops/lasterm/commit/4edd39ea5c71981c2640942bd41b73c4509f00fc))
* **web:** a channel index fetch keeps a display title set while it was in flight ([#1132](https://github.com/khiops/lasterm/issues/1132)) ([0d83b54](https://github.com/khiops/lasterm/commit/0d83b54533cc3a0ed9e1d5dbb2b8cb3527e76355))
* **web:** a host list's publish into the channel index survives an older index response ([#1152](https://github.com/khiops/lasterm/issues/1152)) ([0cc6bb3](https://github.com/khiops/lasterm/commit/0cc6bb3b2e979c942cfdf13b4e56d3c086d9722a))
* **web:** a title set during a list fetch outlives the older row it commits ([#1126](https://github.com/khiops/lasterm/issues/1126)) ([3837354](https://github.com/khiops/lasterm/commit/3837354941fe02035c6fb728d8e4682f0bad3bdc))
* **web:** an older channel index response no longer replaces a newer one ([#1146](https://github.com/khiops/lasterm/issues/1146)) ([11673c1](https://github.com/khiops/lasterm/commit/11673c11f469091e5bb2e51697a5dee975e57b77))


### Tests

* **web:** a test per setting that sees its effect, not a scan of the sources ([#937](https://github.com/khiops/lasterm/issues/937)) ([#1142](https://github.com/khiops/lasterm/issues/1142)) ([bcb509a](https://github.com/khiops/lasterm/commit/bcb509ae7b9b2d1a62594b67ebe54f305825f2dd))


### Documentation

* **root:** Store news for a live restart staying live ([#1113](https://github.com/khiops/lasterm/issues/1113)) ([#1158](https://github.com/khiops/lasterm/issues/1158)) ([77b51a7](https://github.com/khiops/lasterm/commit/77b51a748b7dbf92bf1dbd6e98d83e9e741f9e7d))
* **root:** Store news for downloading a file from a terminal's host ([#840](https://github.com/khiops/lasterm/issues/840)) ([#1154](https://github.com/khiops/lasterm/issues/1154)) ([15184ff](https://github.com/khiops/lasterm/commit/15184ff649773ed4c5f5d814c1eb44fa560a5c48))
* **root:** Store news for the remote daemon relay ([#755](https://github.com/khiops/lasterm/issues/755)) ([#1137](https://github.com/khiops/lasterm/issues/1137)) ([a1a8553](https://github.com/khiops/lasterm/commit/a1a85531b4161a2103e387a25cf39659cf24b938))
* **root:** Store news for Windows hosts keeping their agent ([#755](https://github.com/khiops/lasterm/issues/755)) ([#1145](https://github.com/khiops/lasterm/issues/1145)) ([38ae9ff](https://github.com/khiops/lasterm/commit/38ae9ff87e2df9a83babb454ffdc4d53d5910641))
* **root:** the Store listing says Windows hosts can keep their agent ([#755](https://github.com/khiops/lasterm/issues/755)) ([#1159](https://github.com/khiops/lasterm/issues/1159)) ([dec74ae](https://github.com/khiops/lasterm/commit/dec74aee78e9560b321c3cbcd8f01729be187dae))

## [0.20.0](https://github.com/khiops/lasterm/compare/v0.19.1...v0.20.0) (2026-11-21)


### Features

* count a stop only after STOP_ACCEPTED, and reach the agent left on a host ([#700](https://github.com/khiops/lasterm/issues/700), [#701](https://github.com/khiops/lasterm/issues/701)) ([#1096](https://github.com/khiops/lasterm/issues/1096)) ([9f5618c](https://github.com/khiops/lasterm/commit/9f5618c300865b467b21e349fc00d062164272de))
* **hub:** an ended terminal shows its exact last screen and its latest end ([#1093](https://github.com/khiops/lasterm/issues/1093)) ([52061eb](https://github.com/khiops/lasterm/commit/52061ebb5694e3df9056dcc8727b5984e630d08d)), closes [#933](https://github.com/khiops/lasterm/issues/933) [#932](https://github.com/khiops/lasterm/issues/932)
* **root:** run a development build beside the Store install ([#1085](https://github.com/khiops/lasterm/issues/1085)) ([1125082](https://github.com/khiops/lasterm/commit/112508245d2fcf44b61a5fa4aa4eb67176e9769a)), closes [#1084](https://github.com/khiops/lasterm/issues/1084)
* **web:** ask before a multi-line paste that would run line by line ([#1092](https://github.com/khiops/lasterm/issues/1092)) ([db1e54d](https://github.com/khiops/lasterm/commit/db1e54d5258cb183dfff6756f3d37d5543f1dfe5)), closes [#1015](https://github.com/khiops/lasterm/issues/1015)


### Bug Fixes

* **agent:** apply a terminal's end only to its own run around a restart ([#1103](https://github.com/khiops/lasterm/issues/1103)) ([8db8817](https://github.com/khiops/lasterm/commit/8db8817572d7bf98c1a0559d194488af3ba7e204)), closes [#1089](https://github.com/khiops/lasterm/issues/1089)
* **hub,web:** the dead-channel purge answers the ids it deleted ([#1116](https://github.com/khiops/lasterm/issues/1116)) ([9f76504](https://github.com/khiops/lasterm/commit/9f76504b06d36b6655a7043802fc074d5e9fbbe8))
* **hub:** a failing spool write no longer throws out of CHANNEL_EXIT handling ([#1101](https://github.com/khiops/lasterm/issues/1101)) ([c2224fd](https://github.com/khiops/lasterm/commit/c2224fd7d9fbb8b83128ff7491c1e840197bb150)), closes [#1098](https://github.com/khiops/lasterm/issues/1098)
* **hub:** a refused stop leaves the uploads it asked about running ([#1107](https://github.com/khiops/lasterm/issues/1107)) ([6ed5939](https://github.com/khiops/lasterm/commit/6ed59394047d2c8bd0940c36034f626968775b17)), closes [#1102](https://github.com/khiops/lasterm/issues/1102)
* **web:** a channel deleted during a list fetch stays out of its result ([#1105](https://github.com/khiops/lasterm/issues/1105)) ([51c193a](https://github.com/khiops/lasterm/commit/51c193afc0e78767b59e9b7ac025054f9fd4dd67))
* **web:** ask before stopping uploads when stopping or replacing an agent ([#1090](https://github.com/khiops/lasterm/issues/1090)) ([#1100](https://github.com/khiops/lasterm/issues/1100)) ([f144038](https://github.com/khiops/lasterm/commit/f1440385d2be2f42656855bb7b1247ac02dd7fc8))
* **web:** keep a status heard during a list fetch over its older rows ([#1099](https://github.com/khiops/lasterm/issues/1099)) ([dcb0449](https://github.com/khiops/lasterm/commit/dcb0449e4ef3a506a7719dd60897cb614d3defd1))


### Tests

* **hub,web:** cover [#910](https://github.com/khiops/lasterm/issues/910)'s untested decisions from its unit list ([#957](https://github.com/khiops/lasterm/issues/957)) ([#1114](https://github.com/khiops/lasterm/issues/1114)) ([01881d5](https://github.com/khiops/lasterm/commit/01881d596deaafa537a254d75eccbf346d6f0b96))


### Documentation

* **root:** Store news for an ended terminal's exact last screen and latest end ([#1095](https://github.com/khiops/lasterm/issues/1095)) ([1f090e5](https://github.com/khiops/lasterm/commit/1f090e5bcb63d3a465e1bcbf852278fd5b5df748))
* **root:** Store news for asking before a multi-line paste ([#1094](https://github.com/khiops/lasterm/issues/1094)) ([1f6ea3b](https://github.com/khiops/lasterm/commit/1f6ea3be52b68c027eec47cfae19b2e9f56146ac))
* **root:** Store news for reaching the agent left on a host and confirmed stops ([#700](https://github.com/khiops/lasterm/issues/700), [#701](https://github.com/khiops/lasterm/issues/701)) ([#1097](https://github.com/khiops/lasterm/issues/1097)) ([bd4b59e](https://github.com/khiops/lasterm/commit/bd4b59ea9ec6e1ec9de7cb3cd625a9dceaccc007))


### CI/CD

* **apt-install:** fail over to archive.ubuntu.com when the runner's mirror is too slow ([#1087](https://github.com/khiops/lasterm/issues/1087)) ([0f70238](https://github.com/khiops/lasterm/commit/0f70238b3a0762c738f28c8511308a209936cda7)), closes [#1083](https://github.com/khiops/lasterm/issues/1083)
* key the Rust caches on rust-toolchain.toml only, save apt caches from main only ([#1088](https://github.com/khiops/lasterm/issues/1088)) ([a5d9e48](https://github.com/khiops/lasterm/commit/a5d9e48fdf6556e439a034117ca8579d64c1eeff)), closes [#748](https://github.com/khiops/lasterm/issues/748)

## [0.19.1](https://github.com/khiops/lasterm/compare/v0.19.0...v0.19.1) (2026-11-19)


### Bug Fixes

* **agent:** follow a lone paste end marker with the wake record on Windows 26100 ([#1080](https://github.com/khiops/lasterm/issues/1080)) ([dac3e33](https://github.com/khiops/lasterm/commit/dac3e3397c6d97c3a45af722a6b958f87ba2b0bd)), closes [#1075](https://github.com/khiops/lasterm/issues/1075)


### Documentation

* **root:** Store news for the paste end held on Windows 26100 ([#1082](https://github.com/khiops/lasterm/issues/1082)) ([8731616](https://github.com/khiops/lasterm/commit/8731616ca3c29dcf0d3bc4908cb5d81d9ae1a481))

## [0.19.0](https://github.com/khiops/lasterm/compare/v0.18.1...v0.19.0) (2026-11-19)


### Features

* **hub:** reach a ProxyJump that names a saved bastion with its own user or port ([#1047](https://github.com/khiops/lasterm/issues/1047)) ([#1074](https://github.com/khiops/lasterm/issues/1074)) ([3eb3852](https://github.com/khiops/lasterm/commit/3eb38527e6d2f3c9ba1c4b25b2eae37c7e911bf2))


### Bug Fixes

* **hub:** one bearer check for REST, the agent routes and the WebSocket ([#1079](https://github.com/khiops/lasterm/issues/1079)) ([a74f482](https://github.com/khiops/lasterm/commit/a74f482f4bd9759c5bbe57a5c970b276d6984555))
* the desktop loads served assets through the relay as counted blob URLs, never with the asset token ([#1076](https://github.com/khiops/lasterm/issues/1076)) ([6dac392](https://github.com/khiops/lasterm/commit/6dac3925cf49bffe9949fd24e647c027c1f8390a))


### Documentation

* document the winget install of the Store package ([#620](https://github.com/khiops/lasterm/issues/620)) ([#1072](https://github.com/khiops/lasterm/issues/1072)) ([c6cfa9c](https://github.com/khiops/lasterm/commit/c6cfa9cafecdfcb60082e7ea05941184899c1049))
* **root:** Store news for the wallpaper and asset lifetime fix ([#194](https://github.com/khiops/lasterm/issues/194)) ([#1078](https://github.com/khiops/lasterm/issues/1078)) ([6aa25a5](https://github.com/khiops/lasterm/commit/6aa25a56cb44689f7daf926e7524e455838aa597))

## [0.18.1](https://github.com/khiops/lasterm/compare/v0.18.0...v0.18.1) (2026-11-18)


### Bug Fixes

* **agent:** keep DEC line drawing as drawn in an attach's snapshot ([#1013](https://github.com/khiops/lasterm/issues/1013)) ([#1069](https://github.com/khiops/lasterm/issues/1069)) ([ad4824d](https://github.com/khiops/lasterm/commit/ad4824decb533711961cd9a83a52835f38de3d32))
* **agent:** refuse a non-pipe socket path on Windows ([#733](https://github.com/khiops/lasterm/issues/733)) ([#1064](https://github.com/khiops/lasterm/issues/1064)) ([b18c56a](https://github.com/khiops/lasterm/commit/b18c56a6e2fd2e082d15d6fdfac4538fb5e66c39))
* **web:** send xterm's binary mouse reports to the program ([#1016](https://github.com/khiops/lasterm/issues/1016)) ([#1063](https://github.com/khiops/lasterm/issues/1063)) ([e891e16](https://github.com/khiops/lasterm/commit/e891e16453a7f009614017e78f8ae6c04da681fc))


### Tests

* wait on the condition in five flaky tests, and clear a refused socket's AUTH deadline ([#1066](https://github.com/khiops/lasterm/issues/1066)) ([8b18bb7](https://github.com/khiops/lasterm/commit/8b18bb7c95313dc81f15e7c2691048069fc81d78))


### Documentation

* **root:** Store news for DEC line drawing after an attach ([#1013](https://github.com/khiops/lasterm/issues/1013)) ([#1071](https://github.com/khiops/lasterm/issues/1071)) ([55a6c04](https://github.com/khiops/lasterm/commit/55a6c0489cd11c9cdea9b519deca226ed412ae56))


### CI/CD

* **root:** install webkitgtk-webdriver on the Ubuntu 26.04 runner ([#1073](https://github.com/khiops/lasterm/issues/1073)) ([501aa20](https://github.com/khiops/lasterm/commit/501aa208a1c17ea7407d4497146f2db78aa478cd))

## [0.18.0](https://github.com/khiops/lasterm/compare/v0.17.2...v0.18.0) (2026-11-16)


### Features

* **hub:** per-host connection timeout ([#1034](https://github.com/khiops/lasterm/issues/1034)) ([#1051](https://github.com/khiops/lasterm/issues/1051)) ([04e5475](https://github.com/khiops/lasterm/commit/04e54755afdd91111869588008208f512647f962))
* paste more than 64 KiB, with end-to-end flow control ([#1014](https://github.com/khiops/lasterm/issues/1014)) ([#1020](https://github.com/khiops/lasterm/issues/1020)) ([fe2d319](https://github.com/khiops/lasterm/commit/fe2d3198cb3cadb40aad8e1cc5acb4445e1cabcc))


### Bug Fixes

* **agent:** never cut an escape sequence between output and a snapshot ([#954](https://github.com/khiops/lasterm/issues/954)) ([#1061](https://github.com/khiops/lasterm/issues/1061)) ([c0541ff](https://github.com/khiops/lasterm/commit/c0541ffccb37528265fc1282551569288dd89d09))
* **agent:** wake conhost after a lone paste end marker on Windows 26100 ([#1058](https://github.com/khiops/lasterm/issues/1058)) ([c959d83](https://github.com/khiops/lasterm/commit/c959d838fa0de5d0d1a20f8c95c9d83686a10ce2)), closes [#1030](https://github.com/khiops/lasterm/issues/1030)
* **hub:** keep the terminals a daemon holds after the first startup connection fails ([#1060](https://github.com/khiops/lasterm/issues/1060)) ([9760a75](https://github.com/khiops/lasterm/commit/9760a75b1e8bfdc4d7208b2fde6c5c6f4cd4036e)), closes [#981](https://github.com/khiops/lasterm/issues/981)
* **hub:** link a ProxyJump only when it reaches the bastion as written, and test the jump the host stores ([#1053](https://github.com/khiops/lasterm/issues/1053)) ([f3c27fb](https://github.com/khiops/lasterm/commit/f3c27fb6892fd2a62813799951e56c1677739d1b)), closes [#1040](https://github.com/khiops/lasterm/issues/1040) [#1042](https://github.com/khiops/lasterm/issues/1042)
* **hub:** resolve ~/.ssh/config entries as OpenSSH does ([#1038](https://github.com/khiops/lasterm/issues/1038)) ([#1048](https://github.com/khiops/lasterm/issues/1048)) ([dcf1ab5](https://github.com/khiops/lasterm/commit/dcf1ab5520430121dec1ba10da019df28fecda63)), closes [#1039](https://github.com/khiops/lasterm/issues/1039)
* **hub:** take a detached session back when a terminal starts or attaches on its host ([#955](https://github.com/khiops/lasterm/issues/955)) ([#1059](https://github.com/khiops/lasterm/issues/1059)) ([059c2b4](https://github.com/khiops/lasterm/commit/059c2b4f1ed72489d5632b8fa19f836896baa4c8))
* **web:** keep a tab's rename, menu and drag on that tab when another closes ([#1024](https://github.com/khiops/lasterm/issues/1024)) ([63cb5fb](https://github.com/khiops/lasterm/commit/63cb5fbef7c43a4e3fe0f27e6d474526f339e653)), closes [#990](https://github.com/khiops/lasterm/issues/990)
* **web:** offer to start a new terminal again after a reload, not show it gone ([#1041](https://github.com/khiops/lasterm/issues/1041)) ([1c53df0](https://github.com/khiops/lasterm/commit/1c53df041be0bb3e963da5badb4d56a2b658a0ad)), closes [#992](https://github.com/khiops/lasterm/issues/992)
* **web:** pick a ~/.ssh/config entry with the method the import stores ([#1021](https://github.com/khiops/lasterm/issues/1021)) ([3f54b4e](https://github.com/khiops/lasterm/commit/3f54b4e15efefa9a5332bdb7cb53de52219189e3)), closes [#1009](https://github.com/khiops/lasterm/issues/1009)
* **web:** preserve picked SSH config fields ([#1036](https://github.com/khiops/lasterm/issues/1036)) ([a1f9679](https://github.com/khiops/lasterm/commit/a1f967955b09d3cdf11426325c69885582fa2f64)), closes [#1022](https://github.com/khiops/lasterm/issues/1022)
* **web:** re-apply a pane's host theme and cursor blink when they change ([#1025](https://github.com/khiops/lasterm/issues/1025)) ([331fb68](https://github.com/khiops/lasterm/commit/331fb68d4ad4bd2cb0e0f73ada09a3fc89d5061d)), closes [#997](https://github.com/khiops/lasterm/issues/997) [#998](https://github.com/khiops/lasterm/issues/998)
* **web:** state the real deadline in the SPAWN timeout message ([#1035](https://github.com/khiops/lasterm/issues/1035)) ([d9047b5](https://github.com/khiops/lasterm/commit/d9047b519fb241f92ce130c671a984f5c1c52ede)), closes [#1033](https://github.com/khiops/lasterm/issues/1033)
* **web:** test and store a picked ssh_config entry under its alias ([#1037](https://github.com/khiops/lasterm/issues/1037)) ([#1043](https://github.com/khiops/lasterm/issues/1043)) ([5b11574](https://github.com/khiops/lasterm/commit/5b115744490b4fe5d5e85f236e9af3be6e965aaa))


### Tests

* **agent:** type a second byte a moment after a closed paste, past conhost's held input ([#1031](https://github.com/khiops/lasterm/issues/1031)) ([2a323a9](https://github.com/khiops/lasterm/commit/2a323a97139bc7e2a147e5bb6a2968a774ea3368))
* **hub:** close the files the mock SFTP server was still opening when it closes ([#1046](https://github.com/khiops/lasterm/issues/1046)) ([#1050](https://github.com/khiops/lasterm/issues/1050)) ([50358d4](https://github.com/khiops/lasterm/commit/50358d41f5c43f5d3271c8d407aa72801de6e1b6))
* **web:** end a window's pending SPAWNs when App.spec unmounts it ([#1052](https://github.com/khiops/lasterm/issues/1052)) ([#1055](https://github.com/khiops/lasterm/issues/1055)) ([2593b2b](https://github.com/khiops/lasterm/commit/2593b2b7a9579a06137e015d32327bc9e545bf36))


### Documentation

* **root:** add Store news for a rename or menu kept on its tab ([#990](https://github.com/khiops/lasterm/issues/990)) ([#1026](https://github.com/khiops/lasterm/issues/1026)) ([2e53499](https://github.com/khiops/lasterm/commit/2e534995a4335eb5d3ed213292b3ea960e94213b))
* **root:** Store news for a per-host connection timeout ([#1034](https://github.com/khiops/lasterm/issues/1034)) ([#1056](https://github.com/khiops/lasterm/issues/1056)) ([1596e0b](https://github.com/khiops/lasterm/commit/1596e0b0b4c74bc2672a0ccf9ec69be24f38661c))
* **root:** Store news for a ProxyJump kept with its own user or port ([#1040](https://github.com/khiops/lasterm/issues/1040), [#1042](https://github.com/khiops/lasterm/issues/1042)) ([#1057](https://github.com/khiops/lasterm/issues/1057)) ([a0872ee](https://github.com/khiops/lasterm/commit/a0872ee7604cfde58fcf3faac98038c4d4aee865))
* **root:** Store news for an attach while a terminal prints ([#954](https://github.com/khiops/lasterm/issues/954)) ([#1062](https://github.com/khiops/lasterm/issues/1062)) ([2f83876](https://github.com/khiops/lasterm/commit/2f8387644f8c297f6300489d30c49eff9f4402fb))
* **root:** Store news for hosts from ~/.ssh/config getting ssh's settings ([#1038](https://github.com/khiops/lasterm/issues/1038)) ([#1049](https://github.com/khiops/lasterm/issues/1049)) ([ff7a67a](https://github.com/khiops/lasterm/commit/ff7a67a02dcfed06c4c3ff46ffdee1a6fc743216))
* **root:** Store news for pastes up to 16 MiB ([#1014](https://github.com/khiops/lasterm/issues/1014)) ([#1029](https://github.com/khiops/lasterm/issues/1029)) ([640d7ce](https://github.com/khiops/lasterm/commit/640d7ce4cdf86d726577db524da3c0711b153a8e))
* **root:** Store news for terminal theme and cursor applied live ([#997](https://github.com/khiops/lasterm/issues/997), [#998](https://github.com/khiops/lasterm/issues/998)) ([#1028](https://github.com/khiops/lasterm/issues/1028)) ([21c6283](https://github.com/khiops/lasterm/commit/21c6283becc580c7bcec0a644186568055d406fc))
* **root:** Store news for Test Connection using a picked entry's alias ([#1037](https://github.com/khiops/lasterm/issues/1037)) ([#1044](https://github.com/khiops/lasterm/issues/1044)) ([c0cc4ac](https://github.com/khiops/lasterm/commit/c0cc4ac0079b2c46ec15c841a93731012d32d80c))
* **root:** Store news for the ~/.ssh/config picker selecting the agent ([#1023](https://github.com/khiops/lasterm/issues/1023)) ([6736daf](https://github.com/khiops/lasterm/commit/6736daf5c5c01c12ba3ef5e55ce961579adfa333))
* **store:** news for a new terminal's pane after a reload ([#1045](https://github.com/khiops/lasterm/issues/1045)) ([c231588](https://github.com/khiops/lasterm/commit/c2315886c1fad9d96f10fbc4e3809de5c46e80fa))

## [0.17.2](https://github.com/khiops/lasterm/compare/v0.17.1...v0.17.2) (2026-11-16)


### Bug Fixes

* **hub:** flush the chunker before answering an ATTACH from the spool ([#956](https://github.com/khiops/lasterm/issues/956)) ([#1003](https://github.com/khiops/lasterm/issues/1003)) ([b9b1e58](https://github.com/khiops/lasterm/commit/b9b1e586fe6104c7f2fbd648c67043b7432a392c))
* **hub:** read a cached ATTACH's screen under the ended output's rules ([#1004](https://github.com/khiops/lasterm/issues/1004)) ([#1007](https://github.com/khiops/lasterm/issues/1007)) ([c389a78](https://github.com/khiops/lasterm/commit/c389a789ce64395487ae4eab98ff75f0361e4d21))
* **hub:** refuse launch profile bodies the routes cannot store or read back ([#1006](https://github.com/khiops/lasterm/issues/1006)) ([f9ecc64](https://github.com/khiops/lasterm/commit/f9ecc646140ebce59a1f4156e43b97fb33136881)), closes [#916](https://github.com/khiops/lasterm/issues/916)
* **hub:** store a sign-in method for every SSH host and read it one way ([#1005](https://github.com/khiops/lasterm/issues/1005)) ([7961430](https://github.com/khiops/lasterm/commit/7961430df1b2e3c09d5db874b124cffa41c6c3e2)), closes [#917](https://github.com/khiops/lasterm/issues/917)
* restore a terminal's input modes at attach and adapt input to its program ([#1012](https://github.com/khiops/lasterm/issues/1012)) ([4aa9988](https://github.com/khiops/lasterm/commit/4aa9988a44da1efaed319bd2db73bcffac1b84ae))
* **web:** a new terminal keeps its spawn when its pane is split or moved ([#993](https://github.com/khiops/lasterm/issues/993)) ([ceece9a](https://github.com/khiops/lasterm/commit/ceece9a058297521dd461a7b253547a022a30211)), closes [#980](https://github.com/khiops/lasterm/issues/980)
* **web:** give each terminal a pane shows an xterm of its own ([#966](https://github.com/khiops/lasterm/issues/966)) ([#999](https://github.com/khiops/lasterm/issues/999)) ([cb294e5](https://github.com/khiops/lasterm/commit/cb294e5a1d78bfe931734a8116a2e24e6618ee71))
* **web:** give the keyboard back to the pane when Settings closes during its leave ([#986](https://github.com/khiops/lasterm/issues/986)) ([5b9070e](https://github.com/khiops/lasterm/commit/5b9070eacafe6ce15931e8dca2c99458959d0288)), closes [#940](https://github.com/khiops/lasterm/issues/940)
* **web:** replace a screen that missed output with the live answer ([#1010](https://github.com/khiops/lasterm/issues/1010)) ([4d66259](https://github.com/khiops/lasterm/commit/4d662590acdbaefaef6758f4f7e5d0451f94c1e4))
* **web:** select the whole name when renaming a tab ([#988](https://github.com/khiops/lasterm/issues/988)) ([4ffdcb1](https://github.com/khiops/lasterm/commit/4ffdcb1d898b3340b598b1750a44298b4990769f)), closes [#941](https://github.com/khiops/lasterm/issues/941)


### Tests

* **agent:** make the stale socket one that never listened ([#913](https://github.com/khiops/lasterm/issues/913)) ([#1001](https://github.com/khiops/lasterm/issues/1001)) ([c8364ba](https://github.com/khiops/lasterm/commit/c8364ba525b934d1f1d23c5b39046f247f51dd62))


### Documentation

* **root:** Store news for a new terminal split or moved while it starts ([#980](https://github.com/khiops/lasterm/issues/980)) ([#995](https://github.com/khiops/lasterm/issues/995)) ([e5215a9](https://github.com/khiops/lasterm/commit/e5215a9bf213b48b758d4d8fabff38c791e63129))
* **root:** Store news for a pane switched to another terminal ([#966](https://github.com/khiops/lasterm/issues/966)) ([#1000](https://github.com/khiops/lasterm/issues/1000)) ([e784f1d](https://github.com/khiops/lasterm/commit/e784f1d7a2bb828a26f4a92cdb7966de7280fd61))
* **root:** Store news for a tab rename that selects the name ([#941](https://github.com/khiops/lasterm/issues/941)) ([#989](https://github.com/khiops/lasterm/issues/989)) ([3444d4d](https://github.com/khiops/lasterm/commit/3444d4d2d859e1dd7f0e35ea140070a73b4778e8))
* **root:** Store news for Settings giving the keyboard back to its pane ([#987](https://github.com/khiops/lasterm/issues/987)) ([d6914b0](https://github.com/khiops/lasterm/commit/d6914b05462b8ad019b42d274137fddad93d1de6))
* **root:** Store news for the reattach modes and the current screen after a reconnect ([#1012](https://github.com/khiops/lasterm/issues/1012), [#1010](https://github.com/khiops/lasterm/issues/1010)) ([896b277](https://github.com/khiops/lasterm/commit/896b277ad388f5431752eb31cf34b11dad18177e))

## [0.17.1](https://github.com/khiops/lasterm/compare/v0.17.0...v0.17.1) (2026-11-14)


### Bug Fixes

* **agent:** a snapshot reaches the hub after the output it shows, before what follows ([#931](https://github.com/khiops/lasterm/issues/931)) ([#961](https://github.com/khiops/lasterm/issues/961)) ([13082fd](https://github.com/khiops/lasterm/commit/13082fdb61224c06989c0ea117015f190cc4df68))
* **desktop:** declare the desktop crate's own cargo workspace ([#939](https://github.com/khiops/lasterm/issues/939)) ([#947](https://github.com/khiops/lasterm/issues/947)) ([7d1127d](https://github.com/khiops/lasterm/commit/7d1127d9233f69ea291efe6e378572ebea94f817))
* **hub:** bring an ended terminal back from its pane with its launch profile ([#953](https://github.com/khiops/lasterm/issues/953)) ([9dd21ae](https://github.com/khiops/lasterm/commit/9dd21ae2ac461e819b0db8a13942f65d626be56b)), closes [#858](https://github.com/khiops/lasterm/issues/858)
* **hub:** report an elevated spawn's first failure other than a missing password ([#974](https://github.com/khiops/lasterm/issues/974)) ([68e156a](https://github.com/khiops/lasterm/commit/68e156a562cd2e2be10762e217b827569cac0c4f)), closes [#958](https://github.com/khiops/lasterm/issues/958)
* **hub:** sweep the sessions a hub no longer holds at start, and list open ones ([#911](https://github.com/khiops/lasterm/issues/911)) ([#960](https://github.com/khiops/lasterm/issues/960)) ([98dd942](https://github.com/khiops/lasterm/commit/98dd9424321b1a6324199c1505de8ed469735b33))
* **web:** a pane owes its spawn only while it shows the pending id ([#976](https://github.com/khiops/lasterm/issues/976)) ([bed6b4b](https://github.com/khiops/lasterm/commit/bed6b4b9a30383f3079547fef190d956a835be34)), closes [#971](https://github.com/khiops/lasterm/issues/971)
* **web:** attach a terminal a pane spawned when it is given it back ([#969](https://github.com/khiops/lasterm/issues/969)) ([cb3ae01](https://github.com/khiops/lasterm/commit/cb3ae0171e5a2eb67134b23548aa5c483b06f282)), closes [#965](https://github.com/khiops/lasterm/issues/965)
* **web:** take only the attach answers for the terminal a pane shows ([#963](https://github.com/khiops/lasterm/issues/963)) ([b1f2bd0](https://github.com/khiops/lasterm/commit/b1f2bd0ac7b4598eda8baa3c2c3a603de23aca69)), closes [#929](https://github.com/khiops/lasterm/issues/929) [#930](https://github.com/khiops/lasterm/issues/930) [#942](https://github.com/khiops/lasterm/issues/942)


### Tests

* **hub:** bound only the dead worker's stop in the checkpoint fallback specs ([#979](https://github.com/khiops/lasterm/issues/979)) ([d85ee9f](https://github.com/khiops/lasterm/commit/d85ee9f44bd6e0deb5bbb78b4f5a0c433a0d1d4b)), closes [#978](https://github.com/khiops/lasterm/issues/978)
* **hub:** build ssh2 ED25519 fixture keys that ssh2 can read back ([#982](https://github.com/khiops/lasterm/issues/982)) ([e5b09d2](https://github.com/khiops/lasterm/commit/e5b09d217685e6ef90d7c0b4368b94dded7bab56)), closes [#973](https://github.com/khiops/lasterm/issues/973)
* **hub:** port four [#910](https://github.com/khiops/lasterm/issues/910) checks, and test a current daemon by default ([#923](https://github.com/khiops/lasterm/issues/923)) ([#951](https://github.com/khiops/lasterm/issues/951)) ([14e08a9](https://github.com/khiops/lasterm/commit/14e08a9ec97a034bbe79d98c83c0760c30b5d629))
* run the code instead of reading its source in tests, lints for code's shape ([#936](https://github.com/khiops/lasterm/issues/936)) ([#943](https://github.com/khiops/lasterm/issues/943)) ([a1db426](https://github.com/khiops/lasterm/commit/a1db4263586adbe2152f5d71567be34301e460d0))
* **web:** check TerminalPane by mounting it, not by reading its source ([#936](https://github.com/khiops/lasterm/issues/936)) ([#945](https://github.com/khiops/lasterm/issues/945)) ([c9e2dab](https://github.com/khiops/lasterm/commit/c9e2dab8e05855ce81aaac63812451fc7f657669))
* **web:** check the window by mounting it and driving it as a user does ([#936](https://github.com/khiops/lasterm/issues/936)) ([#946](https://github.com/khiops/lasterm/issues/946)) ([6c93979](https://github.com/khiops/lasterm/commit/6c93979e853f341732572e3aaf2175ebca93f48b))
* **web:** explore the pane lifecycle across event orders ([#985](https://github.com/khiops/lasterm/issues/985)) ([d9a7ef1](https://github.com/khiops/lasterm/commit/d9a7ef139faf748b36996402c6a1fd6c143fef92)), closes [#984](https://github.com/khiops/lasterm/issues/984)
* **web:** rest the pointer away before browser specs read what it is not on ([#948](https://github.com/khiops/lasterm/issues/948)) ([#950](https://github.com/khiops/lasterm/issues/950)) ([5c1660f](https://github.com/khiops/lasterm/commit/5c1660f9f7299cef780848938409f66956b4b4fb))


### Documentation

* **root:** Store news for a pane given back the terminal it opened ([#965](https://github.com/khiops/lasterm/issues/965)) ([#970](https://github.com/khiops/lasterm/issues/970)) ([d7c7b2f](https://github.com/khiops/lasterm/commit/d7c7b2f32785b2865f3977bc4640efd3ebf20397))
* **root:** Store news for a pane's attach answers ([#929](https://github.com/khiops/lasterm/issues/929), [#930](https://github.com/khiops/lasterm/issues/930), [#942](https://github.com/khiops/lasterm/issues/942)) ([#964](https://github.com/khiops/lasterm/issues/964)) ([bea3684](https://github.com/khiops/lasterm/commit/bea3684299496a86d37a3d093ca3e689ccc30676))
* **root:** Store news for a reattached terminal shown once ([#931](https://github.com/khiops/lasterm/issues/931)) ([#962](https://github.com/khiops/lasterm/issues/962)) ([51e3f48](https://github.com/khiops/lasterm/commit/51e3f488beb5fcd8072336e4f91b5b3d74f150fb))
* **root:** Store news for a spawn that completes after its pane moved on ([#971](https://github.com/khiops/lasterm/issues/971)) ([#977](https://github.com/khiops/lasterm/issues/977)) ([7993117](https://github.com/khiops/lasterm/commit/799311765cb56b01d6e8320df54441921f87435a))
* **root:** Store news for an elevated terminal's start failure ([#958](https://github.com/khiops/lasterm/issues/958)) ([#975](https://github.com/khiops/lasterm/issues/975)) ([d9b6ecf](https://github.com/khiops/lasterm/commit/d9b6ecf888a527b6c6fd3d519aed08b4703ca918))
* **root:** Store news for restarting an ended terminal with its launch profile ([#952](https://github.com/khiops/lasterm/issues/952)) ([e3e0138](https://github.com/khiops/lasterm/commit/e3e01383cd14672c02b64a4b15451776d8ca1b0a))

## [0.17.0](https://github.com/khiops/lasterm/compare/v0.16.0...v0.17.0) (2026-11-11)


### Features

* **web:** show an ended terminal's last output under its exit card ([#927](https://github.com/khiops/lasterm/issues/927)) ([#934](https://github.com/khiops/lasterm/issues/934)) ([096f259](https://github.com/khiops/lasterm/commit/096f259fb5e079e0da2650e7a502a2acc93495ae))

## [0.16.0](https://github.com/khiops/lasterm/compare/v0.15.3...v0.16.0) (2026-11-10)


### ⚠ BREAKING CHANGES

* **hub:** DELETE /api/hosts/:id and `lasterm host remove` now refuse by default when the host has terminals open (409 TERMINALS_WOULD_END), where they answered 204 before. Pass ?force=true, or --force on the CLI, to delete the host and end its terminals.

### Features

* **agent:** report a terminal's live working directory ([#850](https://github.com/khiops/lasterm/issues/850)) ([d6c6a08](https://github.com/khiops/lasterm/commit/d6c6a08f16d0ba58203a06c810c85740e0837c10))
* **desktop:** ask before quitting while uploads run, and grant file access to the app's page ([#863](https://github.com/khiops/lasterm/issues/863)) ([b1e97e8](https://github.com/khiops/lasterm/commit/b1e97e8743c0e160050b6b83b3d02de8056516b3))
* file transfer settings, behind an experimental switch ([#847](https://github.com/khiops/lasterm/issues/847)) ([2512ef7](https://github.com/khiops/lasterm/commit/2512ef774b88368a39d99cdefb6dbe8179a08d95))
* files panel beside the panes, and the ways to open it ([#861](https://github.com/khiops/lasterm/issues/861)) ([00f197a](https://github.com/khiops/lasterm/commit/00f197a68fa3a186c6e16c417fe199b6b4c8951c))
* **hub:** browse a terminal's host files over SFTP, SSH commands or the hub's own file system ([#849](https://github.com/khiops/lasterm/issues/849)) ([a876af8](https://github.com/khiops/lasterm/commit/a876af8d99bf6599477b084e7a18a3fd5e699b0d))
* **hub:** let a running ssh-agent sign for a key-auth host that holds the key ([#892](https://github.com/khiops/lasterm/issues/892)) ([a614fa1](https://github.com/khiops/lasterm/commit/a614fa12e5d237b94bff041c9abeb70f498aafa5)), closes [#876](https://github.com/khiops/lasterm/issues/876)
* **hub:** upload files to a terminal's host, never overwriting one unasked ([#859](https://github.com/khiops/lasterm/issues/859)) ([affd9af](https://github.com/khiops/lasterm/commit/affd9af3affbcd4706bfb7aeb7464edca2089bb6))
* **hub:** uploads survive a hub restart: kept in meta.db, resumed, discarded and swept ([#867](https://github.com/khiops/lasterm/issues/867)) ([432d599](https://github.com/khiops/lasterm/commit/432d599198c00347f2644df7b1b352d27c4ed64b))
* PowerShell reports its directory, by a $PROFILE snippet or a launch profile switch ([#839](https://github.com/khiops/lasterm/issues/839)) ([#857](https://github.com/khiops/lasterm/issues/857)) ([978073e](https://github.com/khiops/lasterm/commit/978073ec440c2cfc8dad77a434541124f4ad77bd))
* share the writer's files panel with every client showing the terminal ([#864](https://github.com/khiops/lasterm/issues/864)) ([15b137a](https://github.com/khiops/lasterm/commit/15b137ac8dbc9bf4bb576d018a39a4efe1fe8131))
* **web:** resume interrupted uploads after a crash or a restart ([#870](https://github.com/khiops/lasterm/issues/870)) ([1869981](https://github.com/khiops/lasterm/commit/1869981916cea3f0ebf82c72a2f23d88a1f0540f))
* **web:** upload by dropping files on a terminal or on the files panel ([#866](https://github.com/khiops/lasterm/issues/866)) ([c815c61](https://github.com/khiops/lasterm/commit/c815c618687c803e2c68ac4c0e4872e244ae781a))


### Bug Fixes

* a writer that reloads gets its lock, and its terminal's size, back within 10 s ([#851](https://github.com/khiops/lasterm/issues/851)) ([4e28310](https://github.com/khiops/lasterm/commit/4e283106939c4f289042585490b412ab5e74f2b0)), closes [#846](https://github.com/khiops/lasterm/issues/846)
* **agent:** a stop that finds no agent running succeeds, and clears a dead daemon's record ([#879](https://github.com/khiops/lasterm/issues/879)) ([820a15a](https://github.com/khiops/lasterm/commit/820a15a6d7b1ae5dded596682c4808d5c61e4d82)), closes [#871](https://github.com/khiops/lasterm/issues/871)
* **desktop:** own the quit questions by the main window, so they take the keyboard ([#884](https://github.com/khiops/lasterm/issues/884)) ([2c6184e](https://github.com/khiops/lasterm/commit/2c6184ecba528504e9e569539325908549e440a9))
* **desktop:** say "it" of one upload in the quit question ([#880](https://github.com/khiops/lasterm/issues/880)) ([98fdd61](https://github.com/khiops/lasterm/commit/98fdd61478c78cec19322b2f603bb0e5cfd76c0c))
* **hub:** a quit during an upload ends the hub at once, and the desktop leaves ([#878](https://github.com/khiops/lasterm/issues/878)) ([b8c4d82](https://github.com/khiops/lasterm/commit/b8c4d82acfbb4e449b9889de083298edacb91c91))
* **hub:** end a deleted host's terminals once the person was told how many ([#910](https://github.com/khiops/lasterm/issues/910)) ([#922](https://github.com/khiops/lasterm/issues/922)) ([42ffe68](https://github.com/khiops/lasterm/commit/42ffe689b3e1f400c328d2393de942ae6de2e75a))
* **hub:** read the wire names in lasterm host list ([#906](https://github.com/khiops/lasterm/issues/906)) ([ec83756](https://github.com/khiops/lasterm/commit/ec83756a225bfa8859537d3f6cdb9d20ab9e56d8)), closes [#903](https://github.com/khiops/lasterm/issues/903)
* **hub:** read the wire names in lasterm session list ([#905](https://github.com/khiops/lasterm/issues/905)) ([#912](https://github.com/khiops/lasterm/issues/912)) ([b34343a](https://github.com/khiops/lasterm/commit/b34343aa7670067f255788d81e557e4326e785bc))
* **hub:** refuse a malformed port instead of truncating it ([#907](https://github.com/khiops/lasterm/issues/907)) ([27ebc8d](https://github.com/khiops/lasterm/commit/27ebc8d275dab43051282a19311c77d22c26258c)), closes [#902](https://github.com/khiops/lasterm/issues/902)
* **hub:** refuse what the host API cannot store, instead of storing it or answering 500 ([#918](https://github.com/khiops/lasterm/issues/918)) ([161fcc3](https://github.com/khiops/lasterm/commit/161fcc36b88bf91c29316e0caddfd7d75977cf23)), closes [#848](https://github.com/khiops/lasterm/issues/848) [#798](https://github.com/khiops/lasterm/issues/798)
* **hub:** run a Windows upload's scripts in one PowerShell ([#869](https://github.com/khiops/lasterm/issues/869)) ([69477fe](https://github.com/khiops/lasterm/commit/69477fe42ad5720cae342585d71b08d329b8f5a2)), closes [#865](https://github.com/khiops/lasterm/issues/865) [#868](https://github.com/khiops/lasterm/issues/868)
* **hub:** run spool WAL checkpoints on a worker thread ([#786](https://github.com/khiops/lasterm/issues/786)) ([#914](https://github.com/khiops/lasterm/issues/914)) ([aeeb390](https://github.com/khiops/lasterm/commit/aeeb39033c640e6c2ffaab27d721d50935cf4960))
* one size per terminal, decided by the write lock's holder and told to every client ([#841](https://github.com/khiops/lasterm/issues/841)) ([2242a37](https://github.com/khiops/lasterm/commit/2242a371c956423b4c6c0e0124d2fcce327aaad3)), closes [#831](https://github.com/khiops/lasterm/issues/831)
* **root:** clean the workspace's crates before check.sh's cargo steps ([#862](https://github.com/khiops/lasterm/issues/862)) ([daa43db](https://github.com/khiops/lasterm/commit/daa43db2d266ae91ff2f6bd79731520e01e344c6))
* **root:** link the C runtime statically on Windows, and refuse a build that imports it ([#924](https://github.com/khiops/lasterm/issues/924)) ([#928](https://github.com/khiops/lasterm/issues/928)) ([032b48a](https://github.com/khiops/lasterm/commit/032b48aa863a168ed7db47602d4caf923000669a))
* **root:** stop building ssh2's native ciphers, which abort the test workers ([#868](https://github.com/khiops/lasterm/issues/868)) ([#882](https://github.com/khiops/lasterm/issues/882)) ([e8a1ac0](https://github.com/khiops/lasterm/commit/e8a1ac06f936087d8bbedb507710165f86fe9e61))
* **web:** a reader's pane keeps its scrollbars when they are hidden ([#852](https://github.com/khiops/lasterm/issues/852)) ([a6372f4](https://github.com/khiops/lasterm/commit/a6372f48a88aa5594b4bcf17bcf98b7b016a8ae0)), closes [#845](https://github.com/khiops/lasterm/issues/845)
* **web:** refuse an invalid SSH port instead of clearing the stored one ([#904](https://github.com/khiops/lasterm/issues/904)) ([f6c76ee](https://github.com/khiops/lasterm/commit/f6c76ee25a7bcaed7ce06c8418153f9d4376b32e)), closes [#901](https://github.com/khiops/lasterm/issues/901)
* **web:** say a new terminal whose passphrase was not given is not connected ([#877](https://github.com/khiops/lasterm/issues/877)) ([b5392b9](https://github.com/khiops/lasterm/commit/b5392b9b6508e6278ece3e90a94b4a8e0ee18b81)), closes [#875](https://github.com/khiops/lasterm/issues/875)
* **web:** the Thin and Wide scrollbar styles draw different widths ([#856](https://github.com/khiops/lasterm/issues/856)) ([2cf26cf](https://github.com/khiops/lasterm/commit/2cf26cf3be727085614fbce1194d0f27998b8b75)), closes [#853](https://github.com/khiops/lasterm/issues/853)
* **web:** toasts take their ground and colours from the theme ([#830](https://github.com/khiops/lasterm/issues/830)) ([#844](https://github.com/khiops/lasterm/issues/844)) ([0b49f32](https://github.com/khiops/lasterm/commit/0b49f3223d736619de3a5408e8ba2c39c7a1f080))


### Refactoring

* **hub:** drop better-sqlite3, now that the hub runs on node:sqlite ([#899](https://github.com/khiops/lasterm/issues/899)) ([0266c01](https://github.com/khiops/lasterm/commit/0266c01ada0d4571a5de58c175f9a37611b9c419)), closes [#893](https://github.com/khiops/lasterm/issues/893) [#146](https://github.com/khiops/lasterm/issues/146)
* **hub:** open SQLite through node:sqlite, behind an adapter ([#898](https://github.com/khiops/lasterm/issues/898)) ([7a7de35](https://github.com/khiops/lasterm/commit/7a7de3547f3a62637d20484f2fcef04449437783))
* **hub:** ship the native addons beside the executable, checked against digests it embeds ([#900](https://github.com/khiops/lasterm/issues/900)) ([942bc8b](https://github.com/khiops/lasterm/commit/942bc8b5c7ed5071601e7d3785c6e771e2fce9fe)), closes [#889](https://github.com/khiops/lasterm/issues/889)


### Performance

* **hub:** send each SSH packet in one write, now that Nagle is off ([#897](https://github.com/khiops/lasterm/issues/897)) ([001f4d9](https://github.com/khiops/lasterm/commit/001f4d922b0d9c916378cae3ce1cd873a05ceb8e))
* **hub:** small-file uploads: Nagle off on SSH sockets, the window told at once, fewer SFTP round trips ([#886](https://github.com/khiops/lasterm/issues/886)) ([df7e164](https://github.com/khiops/lasterm/commit/df7e16494bb990970a6ca28c1d23e138911cafe1))


### Tests

* **agent:** wait for sleep itself before naming the foreground ([#919](https://github.com/khiops/lasterm/issues/919)) ([#921](https://github.com/khiops/lasterm/issues/921)) ([1268da2](https://github.com/khiops/lasterm/commit/1268da2b6293c43c57684f09214575c8fc1696d8))
* **hub:** guard better-sqlite3 against aborting when the GC reclaims a statement ([#883](https://github.com/khiops/lasterm/issues/883)) ([#887](https://github.com/khiops/lasterm/issues/887)) ([c0c0d25](https://github.com/khiops/lasterm/commit/c0c0d25fee690149e431a93f700f3b35e4b95111))
* **hub:** let a fake agent's queued close arrive before the databases close ([#925](https://github.com/khiops/lasterm/issues/925)) ([#926](https://github.com/khiops/lasterm/issues/926)) ([942411e](https://github.com/khiops/lasterm/commit/942411e9817d40785b9400e297d8e787934f0963))


### Documentation

* add the Microsoft Store competitive analysis ([#826](https://github.com/khiops/lasterm/issues/826)) ([2484409](https://github.com/khiops/lasterm/commit/2484409c2d40fd18203858e38a871eea20f26f2f)), closes [#721](https://github.com/khiops/lasterm/issues/721)
* remove the competitive analysis from this repository ([#828](https://github.com/khiops/lasterm/issues/828)) ([e89a099](https://github.com/khiops/lasterm/commit/e89a099c0f2b158256df38f4bace5eb68144429d))
* **root:** add the Store news for the malformed port refusal ([#907](https://github.com/khiops/lasterm/issues/907)) ([#909](https://github.com/khiops/lasterm/issues/909)) ([78b5a53](https://github.com/khiops/lasterm/commit/78b5a539f5dea54db35e6c7fd6478ebb01f5c379))
* the hub stays in Node and orchestrates; critical paths move to Rust behind Node-API ([#885](https://github.com/khiops/lasterm/issues/885)) ([b016c62](https://github.com/khiops/lasterm/commit/b016c62dee28a5ca1e6b5dde22d0220af6afdd85))

## [0.15.3](https://github.com/khiops/lasterm/compare/v0.15.2...v0.15.3) (2026-10-31)


### Bug Fixes

* **desktop:** keep the hub relay's waits off the window's main thread ([#825](https://github.com/khiops/lasterm/issues/825)) ([91ce981](https://github.com/khiops/lasterm/commit/91ce9819dd48fde8c9dac27352a12eb9eb6965dc)), closes [#824](https://github.com/khiops/lasterm/issues/824)
* **hub:** ask again for a password the server refused, and show no failure for a cancelled prompt ([#819](https://github.com/khiops/lasterm/issues/819)) ([9ca3728](https://github.com/khiops/lasterm/commit/9ca372845360e2f65c8e05196ed7d365a80c965f)), closes [#815](https://github.com/khiops/lasterm/issues/815)
* **hub:** ask again for a wrong SSH key passphrase, and say a cancel as no failure ([#813](https://github.com/khiops/lasterm/issues/813)) ([7cd0d14](https://github.com/khiops/lasterm/commit/7cd0d1411fc09f879e1b23a985406b806431cbef)), closes [#812](https://github.com/khiops/lasterm/issues/812)
* **hub:** bring a terminal back with its own shell, and seed no profile launching another path ([#816](https://github.com/khiops/lasterm/issues/816)) ([#817](https://github.com/khiops/lasterm/issues/817)) ([c8a070f](https://github.com/khiops/lasterm/commit/c8a070fc7130b530687665d4facc5d20c612e60a))
* report each shell once, by a path that lasts (Store aliases, merged /usr) ([#820](https://github.com/khiops/lasterm/issues/820)) ([a264e5c](https://github.com/khiops/lasterm/commit/a264e5c7535e7b2121846907fdc2dba967e00a4f)), closes [#818](https://github.com/khiops/lasterm/issues/818) [#821](https://github.com/khiops/lasterm/issues/821)
* **web:** keep a dropped file from breaking the desktop's IPC, and recover when it breaks anyway ([#823](https://github.com/khiops/lasterm/issues/823)) ([77fb2e3](https://github.com/khiops/lasterm/commit/77fb2e3d13a01372279a2df55b82320c6e4ee514)), closes [#822](https://github.com/khiops/lasterm/issues/822)

## [0.15.2](https://github.com/khiops/lasterm/compare/v0.15.1...v0.15.2) (2026-10-31)


### Bug Fixes

* **agent:** report PowerShell as the default shell on Windows ([#806](https://github.com/khiops/lasterm/issues/806)) ([f447785](https://github.com/khiops/lasterm/commit/f4477855ea4fb2c43c7d3bc880b3260e8c858113)), closes [#804](https://github.com/khiops/lasterm/issues/804)
* **hub,web:** keep the default profile the user set when a host reconnects ([#801](https://github.com/khiops/lasterm/issues/801)) ([fa3bf54](https://github.com/khiops/lasterm/commit/fa3bf54ca431e1895daa4b86b7516cbbaea6a03d)), closes [#800](https://github.com/khiops/lasterm/issues/800)
* **hub,web:** one default per host: the launch profile new terminals start ([#803](https://github.com/khiops/lasterm/issues/803)) ([c68168f](https://github.com/khiops/lasterm/commit/c68168fd3b4ef32d07232b8846cc96a05b838e00)), closes [#802](https://github.com/khiops/lasterm/issues/802)
* **hub:** check a host edit with the same rules as its creation ([#796](https://github.com/khiops/lasterm/issues/796)) ([274b0cf](https://github.com/khiops/lasterm/commit/274b0cfaa5c77bb5984c80cf65c9fb6e275bcc90)), closes [#795](https://github.com/khiops/lasterm/issues/795)
* **hub:** keep the Default Shell the user chose, and start terminals with it ([#799](https://github.com/khiops/lasterm/issues/799)) ([0523b1c](https://github.com/khiops/lasterm/commit/0523b1c6f5690491a30129c3cea8c26fa6dba35f)), closes [#794](https://github.com/khiops/lasterm/issues/794)
* **hub:** only flag a strictly older agent as outdated ([#810](https://github.com/khiops/lasterm/issues/810)) ([fce6948](https://github.com/khiops/lasterm/commit/fce69485e116d5d9faba483f1d6edcc8ca7b56db)), closes [#809](https://github.com/khiops/lasterm/issues/809)
* **hub:** replace an outdated agent as soon as it holds no terminals ([#808](https://github.com/khiops/lasterm/issues/808)) ([0fc65e7](https://github.com/khiops/lasterm/commit/0fc65e7b25c0740a00b1b9e8c0817c9da848ca70))


### CI/CD

* **release:** publish each Store submission as soon as it is certified ([#811](https://github.com/khiops/lasterm/issues/811)) ([02f9ad8](https://github.com/khiops/lasterm/commit/02f9ad875988c4c9b0421d58f553b9d73fc402c1))

## [0.15.1](https://github.com/khiops/lasterm/compare/v0.15.0...v0.15.1) (2026-10-30)


### Bug Fixes

* **hub:** delete orphaned spool output, and purge channels in the GC's batches ([#790](https://github.com/khiops/lasterm/issues/790)) ([ed647a6](https://github.com/khiops/lasterm/commit/ed647a6c5cf0b76bc7fdbf2444bf6c305c8f7515))
* **hub:** stop the spool GC freezing the hub and the spool growing ([ab20305](https://github.com/khiops/lasterm/commit/ab20305f4e4a06faf2476f1360e81fea9cc925a0)), closes [#726](https://github.com/khiops/lasterm/issues/726)
* **hub:** stop the spool GC freezing the hub and the spool growing ([#785](https://github.com/khiops/lasterm/issues/785)) ([ab20305](https://github.com/khiops/lasterm/commit/ab20305f4e4a06faf2476f1360e81fea9cc925a0))
* **hub:** tell every client what the hub records of a host, and save only what Edit Host changed ([#791](https://github.com/khiops/lasterm/issues/791)) ([bd5c1af](https://github.com/khiops/lasterm/commit/bd5c1af78a8f6a4ae3f975f3cd5d91b5fa472605)), closes [#789](https://github.com/khiops/lasterm/issues/789)
* **hub:** tell every client when hosts or host groups change ([#788](https://github.com/khiops/lasterm/issues/788)) ([50a5001](https://github.com/khiops/lasterm/commit/50a500144fbe2c78e5cc3190472e366e8534bf36)), closes [#783](https://github.com/khiops/lasterm/issues/783)
* **web:** let Edit Host clear the SSH user, the port and the default shell ([#793](https://github.com/khiops/lasterm/issues/793)) ([2e4b148](https://github.com/khiops/lasterm/commit/2e4b148fa2e3473e0bf8270386b21b0ed86ea2b4)), closes [#792](https://github.com/khiops/lasterm/issues/792)

## [0.15.0](https://github.com/khiops/lasterm/compare/v0.14.3...v0.15.0) (2026-10-28)


### ⚠ BREAKING CHANGES

* **hub:** the pre-release cleanup (#743, #751 and this change) drops hubs and agents of 0.12 and earlier, and daemon connections without AUTH and a hub key; a SPAWN without `env_mode`, an AUTH without `hub_key` and a CHANNEL_STATE_END without `other_owner_channels` are no longer understood.

### Bug Fixes

* **agent:** answer an ATTACH whose snapshot request is dropped ([a3dacb8](https://github.com/khiops/lasterm/commit/a3dacb8fcb70e538605e33efd8241cd483e7a938))
* **agent:** give each terminal its own input queue, so one that takes no input holds up nothing else ([#761](https://github.com/khiops/lasterm/issues/761)) ([cd952a9](https://github.com/khiops/lasterm/commit/cd952a9a8b83ef9db9ec25edeaf41e43f91ad0a4)), closes [#740](https://github.com/khiops/lasterm/issues/740)
* **agent:** hold back a hub's terminals while it does not read ([ebef416](https://github.com/khiops/lasterm/commit/ebef4167c3f22db9ad6a63255ac7b1c75f184807)), closes [#553](https://github.com/khiops/lasterm/issues/553)
* **agent:** hold back a hub's terminals while it does not read ([#736](https://github.com/khiops/lasterm/issues/736)) ([ebef416](https://github.com/khiops/lasterm/commit/ebef4167c3f22db9ad6a63255ac7b1c75f184807))
* **agent:** stop a held-back terminal's input writer from spinning a core ([e48a9f5](https://github.com/khiops/lasterm/commit/e48a9f5fe8467cde56a1c849bab6735aa49221ee))
* **agent:** stop a held-back terminal's input writer from spinning a core ([#779](https://github.com/khiops/lasterm/issues/779)) ([e48a9f5](https://github.com/khiops/lasterm/commit/e48a9f5fe8467cde56a1c849bab6735aa49221ee))
* **hub:** close a timed-out command's channel, and give the SFTP probe the shell's start-up ([#770](https://github.com/khiops/lasterm/issues/770)) ([d37912c](https://github.com/khiops/lasterm/commit/d37912ceb7d5632a8e4246b17ff57f5b6c5f0316)), closes [#764](https://github.com/khiops/lasterm/issues/764)
* **hub:** close an agent's connection on a malformed frame instead of throwing ([#771](https://github.com/khiops/lasterm/issues/771)) ([c801173](https://github.com/khiops/lasterm/commit/c8011738c259fee5eb1eaa73698db2e0b611feb2)), closes [#763](https://github.com/khiops/lasterm/issues/763)
* **hub:** let only a SPAWN's own answers settle it ([a3dacb8](https://github.com/khiops/lasterm/commit/a3dacb8fcb70e538605e33efd8241cd483e7a938)), closes [#777](https://github.com/khiops/lasterm/issues/777)
* **hub:** let only a SPAWN's own answers settle it, and answer every ATTACH the agent receives ([#781](https://github.com/khiops/lasterm/issues/781)) ([a3dacb8](https://github.com/khiops/lasterm/commit/a3dacb8fcb70e538605e33efd8241cd483e7a938))
* **hub:** let only an ATTACH's own reply answer it, and say when a terminal drops input ([#775](https://github.com/khiops/lasterm/issues/775)) ([0c6ecb2](https://github.com/khiops/lasterm/commit/0c6ecb2e25a7b6db02af78f95c3b044f3384a1cb)), closes [#767](https://github.com/khiops/lasterm/issues/767)
* **hub:** move an explicit port past one Windows reserves, as past a taken one ([d39dfaf](https://github.com/khiops/lasterm/commit/d39dfafb6e7f83aee1b2dd684c887c5a3454a99c)), closes [#573](https://github.com/khiops/lasterm/issues/573)
* **hub:** move an explicit port past one Windows reserves, as past a taken one ([#772](https://github.com/khiops/lasterm/issues/772)) ([d39dfaf](https://github.com/khiops/lasterm/commit/d39dfafb6e7f83aee1b2dd684c887c5a3454a99c))
* **hub:** open the databases with db.ts in the executable, and refuse a meta.db from before the baseline ([#756](https://github.com/khiops/lasterm/issues/756)) ([f08889c](https://github.com/khiops/lasterm/commit/f08889c2427e0be7004732b0493e43e76e6af183))
* **hub:** open the databases with db.ts in the single executable ([f08889c](https://github.com/khiops/lasterm/commit/f08889c2427e0be7004732b0493e43e76e6af183)), closes [#745](https://github.com/khiops/lasterm/issues/745)
* **hub:** put a duplicated host in its original's group, right after it ([#752](https://github.com/khiops/lasterm/issues/752)) ([86618c4](https://github.com/khiops/lasterm/commit/86618c4a8c3513d79ea6b4c127ff003b79e2f3e5)), closes [#746](https://github.com/khiops/lasterm/issues/746)
* **hub:** reach a Windows host whose OpenSSH shell is PowerShell ([#738](https://github.com/khiops/lasterm/issues/738)) ([d4af267](https://github.com/khiops/lasterm/commit/d4af2671d369a3f1b971b8021177e53c31cd5acf)), closes [#714](https://github.com/khiops/lasterm/issues/714)
* **hub:** read Windows replies past what a PowerShell profile prints ([e37d9a0](https://github.com/khiops/lasterm/commit/e37d9a08facc7760da4df34e4805777d6f20783a)), closes [#749](https://github.com/khiops/lasterm/issues/749)
* **hub:** read Windows replies past what a PowerShell profile prints ([#762](https://github.com/khiops/lasterm/issues/762)) ([e37d9a0](https://github.com/khiops/lasterm/commit/e37d9a08facc7760da4df34e4805777d6f20783a))
* **hub:** refuse a meta.db from before the migration baseline ([f08889c](https://github.com/khiops/lasterm/commit/f08889c2427e0be7004732b0493e43e76e6af183)), closes [#747](https://github.com/khiops/lasterm/issues/747)
* **hub:** replace a running Windows agent instead of writing over it ([#729](https://github.com/khiops/lasterm/issues/729)) ([39ee0e9](https://github.com/khiops/lasterm/commit/39ee0e9997f2fed70cc50275b0ccb642f015ef89))
* **hub:** run on stdio, and say why, where the SSH server refuses socket forwarding ([#778](https://github.com/khiops/lasterm/issues/778)) ([2dd41e1](https://github.com/khiops/lasterm/commit/2dd41e1a6750e4541a2140cacec0efac9cd7b766)), closes [#765](https://github.com/khiops/lasterm/issues/765)
* **hub:** send the agent over an exec channel where the server offers no SFTP ([#723](https://github.com/khiops/lasterm/issues/723)) ([c94f0f7](https://github.com/khiops/lasterm/commit/c94f0f7c4ad3a469a81d5bdd5f623c511b484641))
* **hub:** spell SHA-256 fingerprints as OpenSSH does ([#717](https://github.com/khiops/lasterm/issues/717)) ([c64517b](https://github.com/khiops/lasterm/commit/c64517bc6114cbd909d45d8edae6daae74684152)), closes [#715](https://github.com/khiops/lasterm/issues/715)
* **hub:** stop the agent upload waiting on a closed SFTP channel ([#727](https://github.com/khiops/lasterm/issues/727)) ([89a7ade](https://github.com/khiops/lasterm/commit/89a7ade78d52e2d25d2376b9b0b2b8f5c5aac2bf)), closes [#710](https://github.com/khiops/lasterm/issues/710)
* **hub:** store an uploaded SSH key in the folder the picker shows ([#774](https://github.com/khiops/lasterm/issues/774)) ([a3b9231](https://github.com/khiops/lasterm/commit/a3b9231f9567cdb013e22bc47e281fbd7a513d8f)), closes [#768](https://github.com/khiops/lasterm/issues/768)
* **hub:** take the padding off SSH pins a 0.14.3 hub stored ([#759](https://github.com/khiops/lasterm/issues/759)) ([85e3d79](https://github.com/khiops/lasterm/commit/85e3d798dd1518ecd541ce1628022ce95e833b29))
* **root:** fit the 0.15.0 Store What's new, and check it on every pull request ([#780](https://github.com/khiops/lasterm/issues/780)) ([7ccedba](https://github.com/khiops/lasterm/commit/7ccedba91a7b64d3f1dbbe81069b69ac7fced50c))
* **root:** install CI's apt packages from cached .deb files ([#735](https://github.com/khiops/lasterm/issues/735)) ([e7a411a](https://github.com/khiops/lasterm/commit/e7a411a2dc434c413b9a7f5b440d5992b584dca2))
* **root:** save rust-cache from main only and give every CI job a timeout ([#744](https://github.com/khiops/lasterm/issues/744)) ([c12a65f](https://github.com/khiops/lasterm/commit/c12a65f9c93f5a65b68d573de1a8f0b20121c082)), closes [#741](https://github.com/khiops/lasterm/issues/741)
* **web:** host dialog reads SSH config entries, and the rail says when hosts or groups did not load ([#757](https://github.com/khiops/lasterm/issues/757), [#758](https://github.com/khiops/lasterm/issues/758)) ([#766](https://github.com/khiops/lasterm/issues/766)) ([c8282bc](https://github.com/khiops/lasterm/commit/c8282bc9446dae7b7512254a391951c8c0fdc6a1))
* **web:** name a host's group by its id in the banner and the rail tooltip ([#737](https://github.com/khiops/lasterm/issues/737)) ([a0f5bdf](https://github.com/khiops/lasterm/commit/a0f5bdf36104731cb030993379e3486791c258a3)), closes [#731](https://github.com/khiops/lasterm/issues/731)
* **web:** read the hub's SSH config entries in camelCase in the host dialog ([#757](https://github.com/khiops/lasterm/issues/757)) ([c8282bc](https://github.com/khiops/lasterm/commit/c8282bc9446dae7b7512254a391951c8c0fdc6a1))
* **web:** say in the rail that the hosts did not load, and keep hosts of unknown groups ([#758](https://github.com/khiops/lasterm/issues/758)) ([c8282bc](https://github.com/khiops/lasterm/commit/c8282bc9446dae7b7512254a391951c8c0fdc6a1))
* **web:** say why the hub refused a host or group action ([#734](https://github.com/khiops/lasterm/issues/734)) ([da9635a](https://github.com/khiops/lasterm/commit/da9635a612ec423c8e21c6998aedb4e4b1865055))
* **web:** say why the hub refused a host or group action ([#734](https://github.com/khiops/lasterm/issues/734)) ([#753](https://github.com/khiops/lasterm/issues/753)) ([da9635a](https://github.com/khiops/lasterm/commit/da9635a612ec423c8e21c6998aedb4e4b1865055))
* **web:** say why the hub refused a host's save ([#730](https://github.com/khiops/lasterm/issues/730)) ([9f0f26b](https://github.com/khiops/lasterm/commit/9f0f26bf697fea450df8f5e3fb0019a543a2a9b8)), closes [#703](https://github.com/khiops/lasterm/issues/703)


### Refactoring

* **agent:** remove compatibility code no release needs ([#743](https://github.com/khiops/lasterm/issues/743)) ([2c8bdb8](https://github.com/khiops/lasterm/commit/2c8bdb82d3b19bb6a5fcfdc4f1a355ff93a87f9c))
* **hub:** drop what the pre-release cleanup left behind ([#760](https://github.com/khiops/lasterm/issues/760)) ([ca870a3](https://github.com/khiops/lasterm/commit/ca870a31fa26dc457c95c12e7af52b7b0cafd9dd))
* **hub:** remove hub-agent compatibility code no release needs ([#751](https://github.com/khiops/lasterm/issues/751)) ([9f76df1](https://github.com/khiops/lasterm/commit/9f76df1ca3be010d19473d243ad6849b97622418))
* **web:** remove web-hub compatibility code no release needs ([#739](https://github.com/khiops/lasterm/issues/739)) ([dd83bc3](https://github.com/khiops/lasterm/commit/dd83bc36c51856552ef820ce1217bbdc0338a3ec))


### Tests

* **agent:** hold the stdio test long enough to fail without backpressure ([ebef416](https://github.com/khiops/lasterm/commit/ebef4167c3f22db9ad6a63255ac7b1c75f184807))
* **hub:** let the SFTP probe's timeout message name the bound it came to ([#782](https://github.com/khiops/lasterm/issues/782)) ([33f9e8b](https://github.com/khiops/lasterm/commit/33f9e8bd7040ec734ca4b97a045e2d74bb175947))


### Documentation

* **root:** make PROTOCOL.md match the code ([#754](https://github.com/khiops/lasterm/issues/754)) ([5cdccab](https://github.com/khiops/lasterm/commit/5cdccabb85e3b205218a23525ab561358b4ff76e)), closes [#732](https://github.com/khiops/lasterm/issues/732)

## [0.14.3](https://github.com/khiops/lasterm/compare/v0.14.2...v0.14.3) (2026-10-27)


### Bug Fixes

* **root:** strip node.exe's signature before building the Windows hub ([#719](https://github.com/khiops/lasterm/issues/719)) ([5794256](https://github.com/khiops/lasterm/commit/5794256921ce7d18ea98b4803eea76d955d5dcea)), closes [#718](https://github.com/khiops/lasterm/issues/718)

## [0.14.2](https://github.com/khiops/lasterm/compare/v0.14.1...v0.14.2) (2026-10-27)


### Bug Fixes

* **hub:** create every missing directory before the agent upload ([#712](https://github.com/khiops/lasterm/issues/712)) ([00cfc5f](https://github.com/khiops/lasterm/commit/00cfc5f0990b4cbd2dda282500f2ca325a987317))
* **hub:** deploy the Windows agent to the host's real LocalAppData ([#716](https://github.com/khiops/lasterm/issues/716)) ([70bc085](https://github.com/khiops/lasterm/commit/70bc0850552f264da737d0ff379906c8102d620d))

## [0.14.1](https://github.com/khiops/lasterm/compare/v0.14.0...v0.14.1) (2026-10-26)


### Bug Fixes

* **desktop:** name the package Lasterm, the name the Store reserved ([#708](https://github.com/khiops/lasterm/issues/708)) ([b84c7c3](https://github.com/khiops/lasterm/commit/b84c7c35d66224f1f0a6be19ad022d6a78daabdc)), closes [#707](https://github.com/khiops/lasterm/issues/707)


### Documentation

* **root:** add the French Store listing ([#705](https://github.com/khiops/lasterm/issues/705)) ([b825e13](https://github.com/khiops/lasterm/commit/b825e131895118571da221f6c24298659c8e2dd4))

## [0.14.0](https://github.com/khiops/lasterm/compare/v0.13.0...v0.14.0) (2026-10-25)


### Features

* **hub:** stop the agent a host keeps, from the host menu ([#704](https://github.com/khiops/lasterm/issues/704)) ([d97cacd](https://github.com/khiops/lasterm/commit/d97cacd138d30b55d7a50491e83af5675c4e62fd))
* **shared,hub,web:** a host's Connect, Reconnect and Disconnect do what they say ([#648](https://github.com/khiops/lasterm/issues/648)) ([#654](https://github.com/khiops/lasterm/issues/654)) ([8426797](https://github.com/khiops/lasterm/commit/84267974316cda9ca2e0865a0afa940fcd01bf66))
* **web:** Ctrl+Shift+T/W and Alt+Shift+=/- for tabs and panes, from one shortcut table ([#634](https://github.com/khiops/lasterm/issues/634)) ([4b9b2f9](https://github.com/khiops/lasterm/commit/4b9b2f91d6bcaf518a894aa722063d2748c4f6a7)), closes [#631](https://github.com/khiops/lasterm/issues/631)
* **web:** full keyboard use — tabs, panes, resize, and the rail, the list and the tab bar ([#637](https://github.com/khiops/lasterm/issues/637)) ([#638](https://github.com/khiops/lasterm/issues/638)) ([1c84079](https://github.com/khiops/lasterm/commit/1c840798222867138c343b14b5ab0c9bbaa45d2e))
* **web:** key hints that follow the focus, and a keyboard shortcuts overlay on Ctrl+/ ([#639](https://github.com/khiops/lasterm/issues/639)) ([#640](https://github.com/khiops/lasterm/issues/640)) ([1876e0c](https://github.com/khiops/lasterm/commit/1876e0c6650e00b7ed82335886ca3824b1c550dd))
* **web:** preselect remote daemon for SSH hosts ([#673](https://github.com/khiops/lasterm/issues/673)) ([45ee032](https://github.com/khiops/lasterm/commit/45ee032b151d9d438edc8881c0e81ed77695d9d7))
* **web:** the empty pane is a host picker; the palette lists hosts the same way ([#625](https://github.com/khiops/lasterm/issues/625)) ([#633](https://github.com/khiops/lasterm/issues/633)) ([893d423](https://github.com/khiops/lasterm/commit/893d4234283dbd1161a1bb1733cf67b065c35e27))
* **web:** the host rail becomes a grid, with Small, Medium and Large badges ([#623](https://github.com/khiops/lasterm/issues/623)) ([#630](https://github.com/khiops/lasterm/issues/630)) ([eb59286](https://github.com/khiops/lasterm/commit/eb59286f936ee660dffb61cdaef6b8ac094ba2cc))


### Bug Fixes

* **agent:** keep terminal arguments and directories out of the log ([#683](https://github.com/khiops/lasterm/issues/683)) ([6d232b5](https://github.com/khiops/lasterm/commit/6d232b538620497776a558044b0c37e04e015149))
* **agent:** write the daemon log one file per day, keeping the last seven ([#646](https://github.com/khiops/lasterm/issues/646)) ([#652](https://github.com/khiops/lasterm/issues/652)) ([49f4e7b](https://github.com/khiops/lasterm/commit/49f4e7bafd68a57949cb1732d36799951f33db87))
* **desktop:** give the window its large icon, for the taskbar ([#636](https://github.com/khiops/lasterm/issues/636)) ([e75e35b](https://github.com/khiops/lasterm/commit/e75e35bd62b508b0f04cd219004b2615dfcd9776))
* **hub,web:** launch profiles save a cleared colour, icon or working directory ([#665](https://github.com/khiops/lasterm/issues/665)) ([#666](https://github.com/khiops/lasterm/issues/666)) ([ede69fa](https://github.com/khiops/lasterm/commit/ede69fa4372f9d7df2b2d7c6fa160e1801002658))
* **hub,web:** the local host keeps its identity, and the host dialog saves clears and the custom command ([#661](https://github.com/khiops/lasterm/issues/661)) ([474a494](https://github.com/khiops/lasterm/commit/474a49436bd11eb8041151ec1715d6c28fd1ccf6))
* **hub:** give a stop the host to itself, and never read a hub close as one ([#702](https://github.com/khiops/lasterm/issues/702)) ([e26eacd](https://github.com/khiops/lasterm/commit/e26eacde6e050a77708ffb9d9f824a0bb41064e0))
* **hub:** log whether an SSH key passphrase was given, never its length ([#644](https://github.com/khiops/lasterm/issues/644)) ([#649](https://github.com/khiops/lasterm/issues/649)) ([3d7c46e](https://github.com/khiops/lasterm/commit/3d7c46e6e8b95b8f9d8eea6e760e70c27100fcb7))
* **hub:** test a host's connection through its jump host ([#686](https://github.com/khiops/lasterm/issues/686)) ([628f93c](https://github.com/khiops/lasterm/commit/628f93c520748d030fcfdccbb39518536665cc8f))
* **hub:** trust a host key only for the route it was seen on ([#689](https://github.com/khiops/lasterm/issues/689)) ([090f32e](https://github.com/khiops/lasterm/commit/090f32e964cabfe959a256ade03dd3f0db1f1afb))
* **web:** centre the switch's thumb ([#641](https://github.com/khiops/lasterm/issues/641)) ([f63c8c2](https://github.com/khiops/lasterm/commit/f63c8c23aa76aaf72dfe2ce21a3730525953d756))
* **web:** let a visual profile's border go back to the host colour ([#663](https://github.com/khiops/lasterm/issues/663)) ([#664](https://github.com/khiops/lasterm/issues/664)) ([9760739](https://github.com/khiops/lasterm/commit/976073956c5cc48414ece41955b0ce7115752c59))
* **web:** let the local host's colour and icon be changed ([#657](https://github.com/khiops/lasterm/issues/657)) ([33d85d2](https://github.com/khiops/lasterm/commit/33d85d2309d3cf6a35798e6dc6f51c89c34d9fdc))
* **web:** open the command palette with Ctrl+Shift+P, and keep it from the PTY ([#627](https://github.com/khiops/lasterm/issues/627)) ([f319029](https://github.com/khiops/lasterm/commit/f3190299ca994b884f726132b98b90b48dcb2771)), closes [#624](https://github.com/khiops/lasterm/issues/624)
* **web:** trim proxy when checking Windows test result ([#676](https://github.com/khiops/lasterm/issues/676)) ([01257b4](https://github.com/khiops/lasterm/commit/01257b45fb6d66634f809eae97801e5b384b69c4)), closes [#672](https://github.com/khiops/lasterm/issues/672)


### Documentation

* **desktop:** describe the automated Store submission after the first ([#682](https://github.com/khiops/lasterm/issues/682)) ([8e5a8b2](https://github.com/khiops/lasterm/commit/8e5a8b2c42791378330bd9ffaf54bfdd70509c9c))
* **root:** add privacy policy ([#678](https://github.com/khiops/lasterm/issues/678)) ([b550f51](https://github.com/khiops/lasterm/commit/b550f5108dacd14c52eecf40571a085ceea1ba67))
* **root:** add the Microsoft Store listing texts ([#679](https://github.com/khiops/lasterm/issues/679)) ([0813faa](https://github.com/khiops/lasterm/commit/0813faa8438059f0c46eaa1aaf11f34af307381e)), closes [#618](https://github.com/khiops/lasterm/issues/618)
* **root:** align public documentation with shipped features and processes ([#670](https://github.com/khiops/lasterm/issues/670)) ([d24ebbb](https://github.com/khiops/lasterm/commit/d24ebbbc6eb823ac1b78a6f11a77951962eee808))
* **root:** drop the device-switch claim until another device can connect ([#669](https://github.com/khiops/lasterm/issues/669)) ([e88086c](https://github.com/khiops/lasterm/commit/e88086c5af5386d22a1e404df42a24990d70319b)), closes [#668](https://github.com/khiops/lasterm/issues/668)
* **root:** say when a known_hosts revocation stops a connection ([#687](https://github.com/khiops/lasterm/issues/687)) ([b5e3f89](https://github.com/khiops/lasterm/commit/b5e3f891ea1b64958ed307bdc9012cf675ac8f44))
* **root:** SECURITY, SPEC and STORAGE say what the code does ([#647](https://github.com/khiops/lasterm/issues/647)) ([#650](https://github.com/khiops/lasterm/issues/650)) ([8f6b0b7](https://github.com/khiops/lasterm/commit/8f6b0b7652411301653fab4775faaa3bfd760cae))
* **root:** state the host-key and CORS rules the code follows ([#690](https://github.com/khiops/lasterm/issues/690)) ([3a1cbbf](https://github.com/khiops/lasterm/commit/3a1cbbf940d6a5b30bb55d5bd9a656527b03480e))
* **root:** state the project model and keep organisational features out of the roadmap ([#667](https://github.com/khiops/lasterm/issues/667)) ([176ea35](https://github.com/khiops/lasterm/commit/176ea356d9b0ea9b2fc89e8d245835a31aa54707))


### CI/CD

* **release:** submit each release to the Microsoft Store ([#681](https://github.com/khiops/lasterm/issues/681)) ([8c56840](https://github.com/khiops/lasterm/commit/8c56840edca27105f8843469be06649cd32aa360))

## [0.13.0](https://github.com/khiops/lasterm/compare/v0.12.0...v0.13.0) (2026-09-28)


### Features

* a remote daemon runs in a systemd scope of its own where the host lingers ([#600](https://github.com/khiops/lasterm/issues/600)) ([#604](https://github.com/khiops/lasterm/issues/604)) ([736effa](https://github.com/khiops/lasterm/commit/736effa9465d099458cc01faa18b5124257117f7))
* a restart whose host is away waits for it, and restarts once it is back ([#605](https://github.com/khiops/lasterm/issues/605)) ([#606](https://github.com/khiops/lasterm/issues/606)) ([c645b89](https://github.com/khiops/lasterm/commit/c645b8932eab4431b8b44d47bdc1d2fc5342c5fa))
* **agent:** a daemon serves several hubs, each with its own terminals ([#552](https://github.com/khiops/lasterm/issues/552)) ([549eab6](https://github.com/khiops/lasterm/commit/549eab6e780478d63a7361ff5934bee1f7044a5e))
* **agent:** terminals start with IUTF8 ([#601](https://github.com/khiops/lasterm/issues/601)) ([#602](https://github.com/khiops/lasterm/issues/602)) ([d437b5f](https://github.com/khiops/lasterm/commit/d437b5f6b4cbe13c56938becdddaea2ef81bd8d7))
* an ended terminal found at launch follows "When a terminal ends" once seen, and the hub remembers why it ended ([#592](https://github.com/khiops/lasterm/issues/592)) ([#593](https://github.com/khiops/lasterm/issues/593)) ([348c40d](https://github.com/khiops/lasterm/commit/348c40d32c7a92a53d2f53d5b6dcc81232189114))
* an ended terminal's overlay reads on any background, and closes without a second question ([#574](https://github.com/khiops/lasterm/issues/574)) ([#575](https://github.com/khiops/lasterm/issues/575)) ([5fc17c7](https://github.com/khiops/lasterm/commit/5fc17c7b14d932d5012effa9c3e41f435856ffe4))
* **hub:** hub identity on a daemon that serves several hubs ([#127](https://github.com/khiops/lasterm/issues/127), hub side) ([#551](https://github.com/khiops/lasterm/issues/551)) ([91b279b](https://github.com/khiops/lasterm/commit/91b279bf1bcca4441831bf19a8289dba4006ed43))
* the terminal's environment — identity, remote login shells, and a real Inherited/Minimal the agent applies, shown and editable ([#576](https://github.com/khiops/lasterm/issues/576)) ([#577](https://github.com/khiops/lasterm/issues/577)) ([33bf668](https://github.com/khiops/lasterm/commit/33bf668952375fe98d3c8305bc782b0dbbbfd24c))
* **web:** "Always do this" also answers the overlays already waiting, as each comes into view ([#586](https://github.com/khiops/lasterm/issues/586)) ([#587](https://github.com/khiops/lasterm/issues/587)) ([3bc1105](https://github.com/khiops/lasterm/commit/3bc11055c1fa58af9bf60bf786f8ea50e9887294))
* **web:** a browser tab that outlived a hub upgrade reloads onto the hub's UI ([#562](https://github.com/khiops/lasterm/issues/562)) ([7c209ff](https://github.com/khiops/lasterm/commit/7c209ff3b6b45ca1812dfca54ed036cac1ec15e7)), closes [#560](https://github.com/khiops/lasterm/issues/560)
* **web:** the web UI is an installable PWA that never gets stuck on an old version ([#564](https://github.com/khiops/lasterm/issues/564)) ([5c90856](https://github.com/khiops/lasterm/commit/5c9085678a2e5b6563969dd2414e083f64ee4d0c))


### Bug Fixes

* a restarted terminal with no directory of its own opens in the host user's home, not the hub's ([#581](https://github.com/khiops/lasterm/issues/581)) ([#582](https://github.com/khiops/lasterm/issues/582)) ([292c18e](https://github.com/khiops/lasterm/commit/292c18e3231ee5b2aa1e26725958ac855fbc6faf))
* a restarted terminal with no shell of its own gets its agent's default, and a revived one keeps its directory ([#583](https://github.com/khiops/lasterm/issues/583)) ([#585](https://github.com/khiops/lasterm/issues/585)) ([a8fbc3e](https://github.com/khiops/lasterm/commit/a8fbc3ed971d530efafd88f50a08d781166ca5c0))
* a terminal stopped from elsewhere is not brought back by a pane set to restart ([#580](https://github.com/khiops/lasterm/issues/580)) ([#584](https://github.com/khiops/lasterm/issues/584)) ([8a64e54](https://github.com/khiops/lasterm/commit/8a64e544db5f24d34f61daeb085705b514cfd0cc))
* **agent:** a terminal's events reach the hub connected now, after its output ([#550](https://github.com/khiops/lasterm/issues/550)) ([fcf0469](https://github.com/khiops/lasterm/commit/fcf0469b183e851bdb0bf08fa1d43ed02e988fd7))
* **agent:** terminals no longer start with SIGPIPE ignored ([#597](https://github.com/khiops/lasterm/issues/597)) ([#598](https://github.com/khiops/lasterm/issues/598)) ([277f03e](https://github.com/khiops/lasterm/commit/277f03e1cf650982297d585f9efb34368dbad959))
* **agent:** the buffer flags are documented as ignored, and the hub stops passing them ([#554](https://github.com/khiops/lasterm/issues/554)) ([0f6f6ee](https://github.com/khiops/lasterm/commit/0f6f6eed891291ff49504575fe3d64d196af02e3))
* **hub:** a host behind a jump is reconnected through it, and its bastion ends with the connection it carried ([#609](https://github.com/khiops/lasterm/issues/609)) ([#610](https://github.com/khiops/lasterm/issues/610)) ([efef0b6](https://github.com/khiops/lasterm/commit/efef0b6a0a1f8795b8c8a5e0a5934e2312ecaa53))
* **hub:** a host that stops answering without closing its SSH connection is lost within a minute ([#607](https://github.com/khiops/lasterm/issues/607)) ([#608](https://github.com/khiops/lasterm/issues/608)) ([b60af37](https://github.com/khiops/lasterm/commit/b60af3741466a1b3c8f74fd48c173ecb4aac8289))
* **hub:** a replaced agent's terminals end "stopped", and no stale answer ends a respawned one ([#599](https://github.com/khiops/lasterm/issues/599)) ([#603](https://github.com/khiops/lasterm/issues/603)) ([06ae838](https://github.com/khiops/lasterm/commit/06ae838c17b0eb25c8017549293b8d184203120f))
* **hub:** owner-only databases and state directory, and token.revoke names who asked ([#567](https://github.com/khiops/lasterm/issues/567)) ([a5208e1](https://github.com/khiops/lasterm/commit/a5208e1b4b61a0666ecfae72ec996c6506dd8206))
* **hub:** status and a reused pid, the daemon's environment, quit routes documented, a deleted daemon log ([#540](https://github.com/khiops/lasterm/issues/540)) ([#568](https://github.com/khiops/lasterm/issues/568)) ([a22eb47](https://github.com/khiops/lasterm/commit/a22eb4780387921ee70ea3afc07cd3d7dfacd5ab))
* **hub:** the hub specs accept only the native build their script recorded ([#545](https://github.com/khiops/lasterm/issues/545)) ([ddc5051](https://github.com/khiops/lasterm/commit/ddc5051f7c0577dc8668015994dc03cf05030c06))
* **hub:** the hub starts while another process reads runtime.json ([#588](https://github.com/khiops/lasterm/issues/588)) ([#589](https://github.com/khiops/lasterm/issues/589)) ([d97dbd8](https://github.com/khiops/lasterm/commit/d97dbd836ab676abf3d8c003aef2c194c9873278))
* **hub:** the missing-agent-binary error points to SPEC.md §3.5 ([#615](https://github.com/khiops/lasterm/issues/615)) ([#616](https://github.com/khiops/lasterm/issues/616)) ([3c0c24d](https://github.com/khiops/lasterm/commit/3c0c24db74868469b3f8ba74289d1eb6a6b84ca3))
* **hub:** the native test record covers the manifests, and skips a build another one wrote into ([#546](https://github.com/khiops/lasterm/issues/546)) ([8758eaa](https://github.com/khiops/lasterm/commit/8758eaa3086e3c156f34916d8cfa8eac6663bc56))
* **hub:** the rebuild a stale native build names cleans its crates first ([#544](https://github.com/khiops/lasterm/issues/544)) ([fc24882](https://github.com/khiops/lasterm/commit/fc2488235a304e13d25f95c443d6c64f6342fd16))
* **hub:** upload the agent beside a running daemon, then rename it over ([#555](https://github.com/khiops/lasterm/issues/555)) ([#557](https://github.com/khiops/lasterm/issues/557)) ([75f9a2e](https://github.com/khiops/lasterm/commit/75f9a2e063c755f8318b0b02a61bb4af81d8a3e2))
* nothing restarts on its own, and a pane shows what the hub answers now ([#559](https://github.com/khiops/lasterm/issues/559)) ([#569](https://github.com/khiops/lasterm/issues/569)) ([fac3bd7](https://github.com/khiops/lasterm/commit/fac3bd7c41c44277f8317eac12a60ed1905309c8))
* **shared,hub,web:** hosts no longer show a "History (days)" that nothing read ([#612](https://github.com/khiops/lasterm/issues/612)) ([d8a8165](https://github.com/khiops/lasterm/commit/d8a816558274237a3c29acdf64339069464894bb))
* **shared,hub,web:** hosts no longer show a "Keep Alive (s)" that nothing read ([#611](https://github.com/khiops/lasterm/issues/611)) ([8b78280](https://github.com/khiops/lasterm/commit/8b78280facecdb8c14d73862119378e88f7e72b1))
* **shared,hub,web:** Settings' scrollbar markers set the key the terminals read ([#614](https://github.com/khiops/lasterm/issues/614)) ([#617](https://github.com/khiops/lasterm/issues/617)) ([31cc1ef](https://github.com/khiops/lasterm/commit/31cc1efbe2c87893d0266c7f76d801fcc2362791))
* **shared:** processes extracting the same addon at once all load it on Windows ([#572](https://github.com/khiops/lasterm/issues/572)) ([d738912](https://github.com/khiops/lasterm/commit/d7389124ebb00d43022cad74b20ac760f5523540))
* **web:** after Reconnect, a pane of another host shows its terminal ended ([#556](https://github.com/khiops/lasterm/issues/556)) ([#558](https://github.com/khiops/lasterm/issues/558)) ([e39a170](https://github.com/khiops/lasterm/commit/e39a170d4d0eff3dfdc34086211b7ee5476d28d3))
* **web:** one host in view, an overlay over every ended terminal, and the card only when the pane asks ([#594](https://github.com/khiops/lasterm/issues/594), [#595](https://github.com/khiops/lasterm/issues/595)) ([#596](https://github.com/khiops/lasterm/issues/596)) ([2703474](https://github.com/khiops/lasterm/commit/2703474098574456d2db2647f1ec84a3ea0faa3b))


### Tests

* **root:** give each protected-fs test its own temporary directory ([#578](https://github.com/khiops/lasterm/issues/578)) ([#579](https://github.com/khiops/lasterm/issues/579)) ([bba13f9](https://github.com/khiops/lasterm/commit/bba13f99dbd105d9a42d4971fe97e9b9b368fd2f))
* **root:** the SEA specs reach the hub through requestHub, the CLI's own transport ([#542](https://github.com/khiops/lasterm/issues/542)) ([ad06c9b](https://github.com/khiops/lasterm/commit/ad06c9b5cc663f9ea81a08cc3f4469b49893b3fb))


### Documentation

* **root:** README, roadmap, decisions and specs match main ([#613](https://github.com/khiops/lasterm/issues/613)) ([a6b1041](https://github.com/khiops/lasterm/commit/a6b104137f2f6079987534dd376f0db30ac737ad))
* **root:** who may end a hub, and what Quit does to a shared local agent ([#566](https://github.com/khiops/lasterm/issues/566)) ([152aba3](https://github.com/khiops/lasterm/commit/152aba30c5df70e7ae4d7ca65c390951b202dcf7))


### CI/CD

* **root:** the Lint job typechecks, so a PR that fails tsc no longer goes green ([#548](https://github.com/khiops/lasterm/issues/548)) ([4c30c21](https://github.com/khiops/lasterm/commit/4c30c2150e05a9b9e4123181aa9a607fa4317dfe)), closes [#541](https://github.com/khiops/lasterm/issues/541)

## [0.12.0](https://github.com/khiops/lasterm/compare/v0.11.0...v0.12.0) (2026-09-23)


### Features

* a host says when the agent serving it is from before an update ([#463](https://github.com/khiops/lasterm/issues/463)) ([ae747f7](https://github.com/khiops/lasterm/commit/ae747f76f64d31833cb7402ab315385960feb887))
* a remote terminal that comes back, ends by itself, or says it cannot ([#455](https://github.com/khiops/lasterm/issues/455)) ([2f88d3b](https://github.com/khiops/lasterm/commit/2f88d3b6ecd78da3ea2f7c2909aef2f7e2222faf))
* **desktop:** build the window for the background it is asked for ([#424](https://github.com/khiops/lasterm/issues/424)) ([1aa929b](https://github.com/khiops/lasterm/commit/1aa929b9f4779b881c3a4379f2ef7bcdf8445bbd))
* **desktop:** offer the restart a background is waiting for ([#425](https://github.com/khiops/lasterm/issues/425)) ([3c47d39](https://github.com/khiops/lasterm/commit/3c47d39844b1e54e6a04165e672f4d48219ecd6e))
* **hub,web:** environment variables per scope ([#430](https://github.com/khiops/lasterm/issues/430)) ([1fb90b2](https://github.com/khiops/lasterm/commit/1fb90b295d5276cdd4c1ba34c935ea6da93750ba))
* **hub,web:** say what a host's first session needs, and offer to open it ([#404](https://github.com/khiops/lasterm/issues/404)) ([61758eb](https://github.com/khiops/lasterm/commit/61758ebc69fc92e1191b3eecc2c663c8c01eb40c))
* **hub:** record the nine security events, in every hub ([#508](https://github.com/khiops/lasterm/issues/508)) ([d1ae191](https://github.com/khiops/lasterm/commit/d1ae191beeb0e9ddaf4fcee5386c8fa640532e5d)), closes [#277](https://github.com/khiops/lasterm/issues/277)
* **hub:** remote terminals that outlive the connection, and the hub ([#453](https://github.com/khiops/lasterm/issues/453)) ([19fd5ce](https://github.com/khiops/lasterm/commit/19fd5ce943cbcc719ad54aa528a1baa4c829e521))
* **hub:** say what this machine's SSH already trusts ([#439](https://github.com/khiops/lasterm/issues/439)) ([a10e512](https://github.com/khiops/lasterm/commit/a10e5120f3596d3120c18355396014dabfff5ed9))
* reach a host through another one (ProxyJump) ([#442](https://github.com/khiops/lasterm/issues/442)) ([6899760](https://github.com/khiops/lasterm/commit/68997602d0be9d4f3f8cf174fe811e379bdf7b41))
* replacing an old agent, when someone asks for it ([#464](https://github.com/khiops/lasterm/issues/464)) ([b46bcb4](https://github.com/khiops/lasterm/commit/b46bcb4060f04307287e9ad6f2f5fd90503fe10f))
* **web:** a tab says which host its terminal is on ([#450](https://github.com/khiops/lasterm/issues/450)) ([88b2e55](https://github.com/khiops/lasterm/commit/88b2e55cefc0bc05327fbc10d0e449653814869b))
* **web:** show one host's tabs, or every host's ([#451](https://github.com/khiops/lasterm/issues/451)) ([6bf6763](https://github.com/khiops/lasterm/commit/6bf6763c6334a42c0868f4a054fa35ca7c008341))
* **web:** show the version before the commit in the title bar ([#410](https://github.com/khiops/lasterm/issues/410)) ([7edf509](https://github.com/khiops/lasterm/commit/7edf50920a93c713a7ca8311cb6b16b20dde39cd))


### Bug Fixes

* a connection that has been displaced is told, not just cut ([#467](https://github.com/khiops/lasterm/issues/467)) ([576a2af](https://github.com/khiops/lasterm/commit/576a2af2c5e3629bcda04ee3f925317a6e9b4944))
* a setting changed in one window reaches every other ([#498](https://github.com/khiops/lasterm/issues/498)) ([46d3c5a](https://github.com/khiops/lasterm/commit/46d3c5a465a7af6e27f392cea5ec65bf5a0ce896)), closes [#479](https://github.com/khiops/lasterm/issues/479)
* a write lock held by a connection that is gone finds the one on screen ([#470](https://github.com/khiops/lasterm/issues/470)) ([db9e856](https://github.com/khiops/lasterm/commit/db9e8565d79ddaacf65346355210d82de464088a))
* **agent:** a daemon takes its own socket with it, and no one else's ([#466](https://github.com/khiops/lasterm/issues/466)) ([bca1b5c](https://github.com/khiops/lasterm/commit/bca1b5cf6a96737b484909d2ac25b3aabd0c00e2))
* **agent:** a socket someone is serving is not a stale one ([#460](https://github.com/khiops/lasterm/issues/460)) ([779bbeb](https://github.com/khiops/lasterm/commit/779bbeba0519f1b66e4c1e4ec4549f7c0a77ffc0))
* **agent:** keep NO_COLOR to the terminal, out of its shells ([#426](https://github.com/khiops/lasterm/issues/426)) ([9c907d5](https://github.com/khiops/lasterm/commit/9c907d5a3894bd349f028279106136589d99d72a))
* **agent:** let a dying reader speak only for its own shell ([#434](https://github.com/khiops/lasterm/issues/434)) ([b3c4137](https://github.com/khiops/lasterm/commit/b3c4137f7ea07567ceae62c2cb8e85d1fd164635))
* **agent:** name the clock the displacement test uses ([#468](https://github.com/khiops/lasterm/issues/468)) ([7b37163](https://github.com/khiops/lasterm/commit/7b37163ebcb290c6fd79986abd1d819197f4d164))
* **agent:** strip the inherited veto before the process has threads ([#433](https://github.com/khiops/lasterm/issues/433)) ([040477f](https://github.com/khiops/lasterm/commit/040477f4a72b96b86f61a4c4cdfc58286c48682a))
* **agent:** the notice goes out before the connection does ([#469](https://github.com/khiops/lasterm/issues/469)) ([15ce0ae](https://github.com/khiops/lasterm/commit/15ce0aeb651df39fb2979c9bbb9e4ef0eb870f8f))
* bring a dead terminal back where it died ([#441](https://github.com/khiops/lasterm/issues/441)) ([7afba8a](https://github.com/khiops/lasterm/commit/7afba8a0c04379ad6273ca070b1e7ef8f22a9858))
* **desktop:** a reloaded page closes the sockets of the one it replaced ([#489](https://github.com/khiops/lasterm/issues/489)) ([30f8a1c](https://github.com/khiops/lasterm/commit/30f8a1cc4bb0c03d86c19af5e635af185369b6bb)), closes [#488](https://github.com/khiops/lasterm/issues/488)
* **desktop:** confirm the hub is gone without asking a localized tool ([#440](https://github.com/khiops/lasterm/issues/440)) ([fcdc126](https://github.com/khiops/lasterm/commit/fcdc126b73f8561d127546e3a1f42b5de331e5ec))
* **desktop:** give the relay room for the burst a reconnect brings ([#422](https://github.com/khiops/lasterm/issues/422)) ([c018af0](https://github.com/khiops/lasterm/commit/c018af011e1f6ba7456aa247bef45f5f768ebf0c))
* **desktop:** let the window material reach the page ([#435](https://github.com/khiops/lasterm/issues/435)) ([f8929a8](https://github.com/khiops/lasterm/commit/f8929a854c01198ad1bdc6ecc8b5d5571f8d9981))
* **desktop:** open the About and help links in the system browser ([#413](https://github.com/khiops/lasterm/issues/413)) ([c822811](https://github.com/khiops/lasterm/commit/c82281175c8fb39a1b092c994a94509207a309fd))
* **desktop:** what the page sends goes out while a hub frame awaits its acknowledgement ([#491](https://github.com/khiops/lasterm/issues/491)) ([3fd27d1](https://github.com/khiops/lasterm/commit/3fd27d1b2a546f81eedfeb9be6eddc78c2ad368b)), closes [#490](https://github.com/khiops/lasterm/issues/490)
* **hub,web:** check the host key in the connection test, and name the host in the prompt ([#402](https://github.com/khiops/lasterm/issues/402)) ([9cefcf9](https://github.com/khiops/lasterm/commit/9cefcf91fb94ed463e177b42eaa05b6e6e92ba07))
* **hub:** a failed quit says what became of the hub, not only the agent ([#503](https://github.com/khiops/lasterm/issues/503)) ([8b4ecfa](https://github.com/khiops/lasterm/commit/8b4ecfa3ac5efc937a5a8d5844328a734bfb35b1)), closes [#125](https://github.com/khiops/lasterm/issues/125)
* **hub:** a failed start releases the lock in bounded time, and publishes where it locked ([#504](https://github.com/khiops/lasterm/issues/504)) ([23598a5](https://github.com/khiops/lasterm/commit/23598a536125ef6e02ed4277c043f01be50d5d8a))
* **hub:** a first start listens while it looks for shells ([#482](https://github.com/khiops/lasterm/issues/482)) ([2e1116b](https://github.com/khiops/lasterm/commit/2e1116be8c638f97375eea417521693f57fa3e41)), closes [#481](https://github.com/khiops/lasterm/issues/481)
* **hub:** a keystroke leaves no line in the log at the default level ([#517](https://github.com/khiops/lasterm/issues/517)) ([1565453](https://github.com/khiops/lasterm/commit/156545383d51b3d688d519cacb019cf70e9f6e9d))
* **hub:** a remote daemon starts on an agent older than the hub, or says why not ([#485](https://github.com/khiops/lasterm/issues/485)) ([a1ac78e](https://github.com/khiops/lasterm/commit/a1ac78ee7a4fc5e34e71907334aefb6f50db8cfe)), closes [#484](https://github.com/khiops/lasterm/issues/484)
* **hub:** a rename reaches the tab of a terminal that has ended ([#478](https://github.com/khiops/lasterm/issues/478)) ([509dd5e](https://github.com/khiops/lasterm/commit/509dd5e7d90da60a1495e44ee88612af3573c8a8)), closes [#477](https://github.com/khiops/lasterm/issues/477)
* **hub:** a revoked token no longer keeps its open WebSockets ([#509](https://github.com/khiops/lasterm/issues/509)) ([acab1ea](https://github.com/khiops/lasterm/commit/acab1ea26d4b1044d306df9dd13ac16d5928af74))
* **hub:** a store outage is not a bad token, and a refused hub is not running ([#506](https://github.com/khiops/lasterm/issues/506)) ([95e97d0](https://github.com/khiops/lasterm/commit/95e97d0bb079657f756cda9a02e2ab700ef1756f))
* **hub:** a terminal that outlived the hub is still snapshotted — and a suite that survives being run ([#458](https://github.com/khiops/lasterm/issues/458)) ([c278f7a](https://github.com/khiops/lasterm/commit/c278f7a3a54baff8d1ebd859fdbdf0e90563e031))
* **hub:** a terminal the agent no longer holds leaves the live map ([#473](https://github.com/khiops/lasterm/issues/473)) ([7dadb32](https://github.com/khiops/lasterm/commit/7dadb325ed7b1876d76c77435a8a1fc49039c6b7)), closes [#472](https://github.com/khiops/lasterm/issues/472)
* **hub:** answer an invalid limit or offset with 400 on every paginated route ([#533](https://github.com/khiops/lasterm/issues/533)) ([c45597d](https://github.com/khiops/lasterm/commit/c45597d7e998e3d099f7cf877e8ef8d533794970)), closes [#530](https://github.com/khiops/lasterm/issues/530)
* **hub:** close the connection before asking about a remote binary ([#446](https://github.com/khiops/lasterm/issues/446)) ([07ed179](https://github.com/khiops/lasterm/commit/07ed179203ace4d6cdf1bcd0bd99fc84c2e5fe6d))
* **hub:** find the SSH agent Windows never announces ([#436](https://github.com/khiops/lasterm/issues/436)) ([36fd404](https://github.com/khiops/lasterm/commit/36fd404494239cf1555871f7de8ad1b5c27d1f08))
* **hub:** keep a restored terminal's title across a hub restart ([#406](https://github.com/khiops/lasterm/issues/406)) ([cda682b](https://github.com/khiops/lasterm/commit/cda682bddfe456c8cbb52c6586f9602d5b1338d8))
* **hub:** let a question for a person wait for its answer ([#445](https://github.com/khiops/lasterm/issues/445)) ([2530aaf](https://github.com/khiops/lasterm/commit/2530aaf9222be79eaa0f097bb3c03a31e55aaebd))
* **hub:** list each Windows shell once in the profile menu ([#414](https://github.com/khiops/lasterm/issues/414)) ([ce1280f](https://github.com/khiops/lasterm/commit/ce1280f1c37a66a8f3d63f49912ad739080a7ef6))
* **hub:** no line per request in hub.log, no secret in any line, and a bounded file ([#520](https://github.com/khiops/lasterm/issues/520)) ([ab66e54](https://github.com/khiops/lasterm/commit/ab66e5483d6292e769f6bf9fe3df02440fc4e333))
* **hub:** pairing codes are stored as a keyed hash, and revocations are recorded ([#535](https://github.com/khiops/lasterm/issues/535)) ([97b0415](https://github.com/khiops/lasterm/commit/97b04158b7ee34bbe6169182958a811bd6890954))
* **hub:** restart a terminal with the environment its scopes set ([#431](https://github.com/khiops/lasterm/issues/431)) ([333d49c](https://github.com/khiops/lasterm/commit/333d49c1c66d1b3c8db7f8f0927160f0eb0d87bd))
* **hub:** status and quit after [#519](https://github.com/khiops/lasterm/issues/519), and a bounded daemon log ([#538](https://github.com/khiops/lasterm/issues/538)) ([0970ac5](https://github.com/khiops/lasterm/commit/0970ac572610c55acf6a2616e03eeb0678f37058)), closes [#525](https://github.com/khiops/lasterm/issues/525)
* **hub:** stop asks who holds a pid within a bound ([#493](https://github.com/khiops/lasterm/issues/493)) ([112a762](https://github.com/khiops/lasterm/commit/112a762ce784c21d9c16be010f44b580102ceb98))
* **hub:** stop measuring the hub's spool with the agent's ruler ([#461](https://github.com/khiops/lasterm/issues/461)) ([ca93466](https://github.com/khiops/lasterm/commit/ca934667f99c94a5e27eff13e5aa855fd4272033))
* **hub:** the CLI asks the hub to keep the connection, so a large answer arrives whole ([#534](https://github.com/khiops/lasterm/issues/534)) ([715f44c](https://github.com/khiops/lasterm/commit/715f44c40136461e2c50d2ffdd5a32962c300ec8))
* **hub:** the CLI gives up on a hub that does not answer, and on a quit it never sent ([#519](https://github.com/khiops/lasterm/issues/519)) ([0427a67](https://github.com/khiops/lasterm/commit/0427a67232e2b5e9312d77d691dd13b033b8e6f7))
* **hub:** the hub specs refuse a stale native build, and name the command that rebuilds it ([#528](https://github.com/khiops/lasterm/issues/528)) ([44539b1](https://github.com/khiops/lasterm/commit/44539b191b0dba87df5eda64a5a43f59cea60e30)), closes [#129](https://github.com/khiops/lasterm/issues/129)
* **hub:** the primary token is compared in constant time, and can no longer be revoked ([#518](https://github.com/khiops/lasterm/issues/518)) ([3ad205b](https://github.com/khiops/lasterm/commit/3ad205b3d18b557cb52c7cd8c6020fa94c0f8ce2)), closes [#514](https://github.com/khiops/lasterm/issues/514) [#515](https://github.com/khiops/lasterm/issues/515)
* **hub:** the reconnect after a dropped link reaches the remote daemon ([#495](https://github.com/khiops/lasterm/issues/495)) ([e1af7ed](https://github.com/khiops/lasterm/commit/e1af7edb6b0988e0530efd5903b75e17944e8428)), closes [#494](https://github.com/khiops/lasterm/issues/494)
* **shared:** only the embedded addon is executed from the addon cache ([#510](https://github.com/khiops/lasterm/issues/510)) ([5c65b13](https://github.com/khiops/lasterm/commit/5c65b13d92888117830cd9c17fe900616add219c))
* stop the spawn clock while a prompt is on screen ([#443](https://github.com/khiops/lasterm/issues/443)) ([3c070be](https://github.com/khiops/lasterm/commit/3c070be8c5684ba9f4715fc271077dab582d4cb0))
* tell someone their terminal is gone, not its id ([#447](https://github.com/khiops/lasterm/issues/447)) ([ba47a69](https://github.com/khiops/lasterm/commit/ba47a69688644818a4608b4d5ad860c4560c6514))
* the theme and the appearance changed in one window reach every other ([#499](https://github.com/khiops/lasterm/issues/499)) ([4cc1c69](https://github.com/khiops/lasterm/commit/4cc1c699435b1457b31a4818448a10a366de9656))
* **web:** a pane names a terminal on another host as its tab does ([#483](https://github.com/khiops/lasterm/issues/483)) ([7e31093](https://github.com/khiops/lasterm/commit/7e310936a72a43d53dfdd65fb603ef09e8489247))
* **web:** a pane speaks to the host its terminal runs on ([#475](https://github.com/khiops/lasterm/issues/475)) ([ea81f3d](https://github.com/khiops/lasterm/commit/ea81f3da19ff70e1f896786711e94177c9288d5c)), closes [#474](https://github.com/khiops/lasterm/issues/474)
* **web:** a restart says when it is under way, why it failed, and stops saying the terminal ended ([#487](https://github.com/khiops/lasterm/issues/487)) ([92a63f9](https://github.com/khiops/lasterm/commit/92a63f91add3e212828752a0e04d68766d85986b))
* **web:** confirm before killing a terminal, and keep it listed as dead ([#408](https://github.com/khiops/lasterm/issues/408)) ([620d6cd](https://github.com/khiops/lasterm/commit/620d6cd5425a66f570b9eee23b881d9751b0d7f3))
* **web:** give the keyboard to the terminal that becomes selected ([#411](https://github.com/khiops/lasterm/issues/411)) ([fbdf2eb](https://github.com/khiops/lasterm/commit/fbdf2ebbe12a7417fce81a385610a06324376142))
* **web:** launch the profiles the active host can run ([#416](https://github.com/khiops/lasterm/issues/416)) ([583e4bd](https://github.com/khiops/lasterm/commit/583e4bd1a62b2f897b41d6a85d481fb14a6361c7))
* **web:** let "Close Pane" close a tab whose only pane is empty ([#405](https://github.com/khiops/lasterm/issues/405)) ([6bd15e0](https://github.com/khiops/lasterm/commit/6bd15e03a185a8bf3e5b3b33270dcda60708725e))
* **web:** let a pane that failed to open try again ([#419](https://github.com/khiops/lasterm/issues/419)) ([9be1085](https://github.com/khiops/lasterm/commit/9be1085955f3cc41ae2c71a4cb2d7f1ab25ce301))
* **web:** let a renamed terminal keep its name in the pane header ([#407](https://github.com/khiops/lasterm/issues/407)) ([69622e6](https://github.com/khiops/lasterm/commit/69622e60598e435f1514c513f91dfd8c6dcac483))
* **web:** let no pane speak before the hub has authenticated it ([#418](https://github.com/khiops/lasterm/issues/418)) ([01ccf84](https://github.com/khiops/lasterm/commit/01ccf841b8ba23e31c59411411f574c7de723782))
* **web:** measure the terminal with the font it will use ([#423](https://github.com/khiops/lasterm/issues/423)) ([b88e3f0](https://github.com/khiops/lasterm/commit/b88e3f0f66e981def5c841f978c9b8df0e468120))
* **web:** name terminals in the command palette as their tabs do ([#412](https://github.com/khiops/lasterm/issues/412)) ([ce0c3dd](https://github.com/khiops/lasterm/commit/ce0c3ddc1da1beae3db1aba2cb9b1858ca79c39f))
* **web:** no lock indicator over a terminal that has ended on another host ([#496](https://github.com/khiops/lasterm/issues/496)) ([a597e60](https://github.com/khiops/lasterm/commit/a597e60e5ae1b55e9f35244a5f2e69a1a611049e))
* **web:** offer only detached terminals in an empty pane ([#409](https://github.com/khiops/lasterm/issues/409)) ([61f859e](https://github.com/khiops/lasterm/commit/61f859e35766bca2df4f4340ab25ef70800c2dd2))
* **web:** requests wait for a relay instead of being refused one ([#480](https://github.com/khiops/lasterm/issues/480)) ([0bcc22a](https://github.com/khiops/lasterm/commit/0bcc22a72f7023129d8b1116b6f5f1f9a4c93233)), closes [#476](https://github.com/khiops/lasterm/issues/476)
* **web:** settings that match the window, tabs that survive a host switch ([#448](https://github.com/khiops/lasterm/issues/448)) ([eab458a](https://github.com/khiops/lasterm/commit/eab458ab3333e0ddf4b802f856dbb63d10bd357d))
* **web:** show what a pane has to say above its terminal ([#417](https://github.com/khiops/lasterm/issues/417)) ([135d290](https://github.com/khiops/lasterm/commit/135d290043c97bef7a5c75b75d85d02304f0db95))
* **web:** stop connect() from dialing over a live socket ([#420](https://github.com/khiops/lasterm/issues/420)) ([ff14141](https://github.com/khiops/lasterm/commit/ff14141ec4000a5f6ddadc95d33d226e4a1da6bf))
* **web:** tell the channel the size the terminal has ([#427](https://github.com/khiops/lasterm/issues/427)) ([354f302](https://github.com/khiops/lasterm/commit/354f3022e77448a853d5cf84386ab9f16af72df9))
* **web:** the pane limit is the one set, and a split past it says so ([#501](https://github.com/khiops/lasterm/issues/501)) ([5da4400](https://github.com/khiops/lasterm/commit/5da4400a0c818512c9fba89439a285195683e739)), closes [#500](https://github.com/khiops/lasterm/issues/500)
* **web:** the window gets what the picker offers, and nothing else ([#452](https://github.com/khiops/lasterm/issues/452)) ([c2559ce](https://github.com/khiops/lasterm/commit/c2559ce87c6c085129c50ab15a7344d140a9df9b))
* **web:** turning off Auto-open Welcome Tab keeps it closed ([#502](https://github.com/khiops/lasterm/issues/502)) ([e068f53](https://github.com/khiops/lasterm/commit/e068f532ef1301da042ab8603775712491bb3cb6))
* what cannot be sent whole is not sent in pieces ([#462](https://github.com/khiops/lasterm/issues/462)) ([f37c8f4](https://github.com/khiops/lasterm/commit/f37c8f41eade771239f2f95b5e798c40cb87fd28))


### Refactoring

* **hub:** only startup may build a hub server; specs use a fixture ([#507](https://github.com/khiops/lasterm/issues/507)) ([0d74a62](https://github.com/khiops/lasterm/commit/0d74a62b5fbfd9362f05f230e4fd0fa4cd9381c8))


### Tests

* **desktop:** the gestures that found the acceptance pass's defects, end to end ([#492](https://github.com/khiops/lasterm/issues/492)) ([2412880](https://github.com/khiops/lasterm/commit/241288092832e1183494c896b8089fc24fa055ec))
* **hub:** assert each validation rule where it lives, one wiring test per route ([#527](https://github.com/khiops/lasterm/issues/527)) ([8b67372](https://github.com/khiops/lasterm/commit/8b67372cd8f8d0e63f5ba525dcd898f56703bbd0))
* **hub:** stop a hub that already exited without waiting for its exit ([#532](https://github.com/khiops/lasterm/issues/532)) ([6958418](https://github.com/khiops/lasterm/commit/6958418b9cf83842c7ac773dade01c0a229833fc))
* **hub:** the hub-lock crate's tests remove the directories they create ([#505](https://github.com/khiops/lasterm/issues/505)) ([74412ac](https://github.com/khiops/lasterm/commit/74412ac60fbc7d73647f5cce5b5e02b27f899a1f))
* **root:** a held file no longer fails a spec, the build scripts honour CARGO_TARGET_DIR, and protected-fs reads the checkout under test ([#539](https://github.com/khiops/lasterm/issues/539)) ([6d611cb](https://github.com/khiops/lasterm/commit/6d611cb1f0c45344d78b82c6b51a30d9ba89d1c8))
* **root:** the SEA specs run the built hub, and fail where it is expected but missing ([#529](https://github.com/khiops/lasterm/issues/529)) ([605fa3d](https://github.com/khiops/lasterm/commit/605fa3da14b234cf3a782aa1a454536b7b59a098)), closes [#147](https://github.com/khiops/lasterm/issues/147)

## [0.11.0](https://github.com/khiops/lasterm/compare/v0.10.6...v0.11.0) (2026-09-19)


### Features

* **desktop,web:** restart the hub from the window when it dies ([#397](https://github.com/khiops/lasterm/issues/397)) ([bacd686](https://github.com/khiops/lasterm/commit/bacd686f4912d7defc1f16cd94f5073cdde71baa)), closes [#143](https://github.com/khiops/lasterm/issues/143)
* **hub,web:** pick a font installed where the hub runs ([#394](https://github.com/khiops/lasterm/issues/394)) ([840f179](https://github.com/khiops/lasterm/commit/840f179af6df8a0d65ce50572babda91389a24fb)), closes [#100](https://github.com/khiops/lasterm/issues/100)


### Bug Fixes

* **agent:** make a hub connection active only once it has authenticated ([#374](https://github.com/khiops/lasterm/issues/374)) ([abd01a1](https://github.com/khiops/lasterm/commit/abd01a1fa8a512dae74d0a84e30e387442eec253))
* **desktop,web:** close the relay control plane's remaining gaps ([#398](https://github.com/khiops/lasterm/issues/398)) ([d6f2e2a](https://github.com/khiops/lasterm/commit/d6f2e2aaee372ba781d3a52f0818e9e775f3093f)), closes [#219](https://github.com/khiops/lasterm/issues/219)
* **desktop:** follow a hub redirect only back to the same endpoint ([#388](https://github.com/khiops/lasterm/issues/388)) ([0e207c2](https://github.com/khiops/lasterm/commit/0e207c2410481f4dca7752f9d73ab321f4275685)), closes [#219](https://github.com/khiops/lasterm/issues/219)
* **desktop:** leave drag and drop to the web page ([#380](https://github.com/khiops/lasterm/issues/380)) ([fe6eca3](https://github.com/khiops/lasterm/commit/fe6eca3e200b5c602d5c3feb0fdb9028e7cc17ab))
* **desktop:** leave no partial pin file behind, and make a new pin durable ([#384](https://github.com/khiops/lasterm/issues/384)) ([e882f5e](https://github.com/khiops/lasterm/commit/e882f5e877b6aab6b6cf75a3bb901ddf58e53500)), closes [#223](https://github.com/khiops/lasterm/issues/223) [#211](https://github.com/khiops/lasterm/issues/211)
* **desktop:** let the terminal's run-time styles through the CSP ([#381](https://github.com/khiops/lasterm/issues/381)) ([2ca945a](https://github.com/khiops/lasterm/commit/2ca945a1d9e6aad16dd47da40f8f4b1a09f14515))
* **desktop:** reset the hub pin only while no desktop runs ([#391](https://github.com/khiops/lasterm/issues/391)) ([88c2748](https://github.com/khiops/lasterm/commit/88c2748e85ca808203a7fb84443a9f728ce6a21d)), closes [#230](https://github.com/khiops/lasterm/issues/230)
* **desktop:** say so when the hub dies instead of reconnecting for ever ([#379](https://github.com/khiops/lasterm/issues/379)) ([fc92848](https://github.com/khiops/lasterm/commit/fc9284809ae9d9b3da0daae853714c72605c041b))
* **desktop:** stop granting page script the right to run the sidecars ([#396](https://github.com/khiops/lasterm/issues/396)) ([5fd3073](https://github.com/khiops/lasterm/commit/5fd3073f6c06f17fc456f7767d238e9c547a2fe9))
* **desktop:** stop the hub a desktop launched when that desktop ends ([#393](https://github.com/khiops/lasterm/issues/393)) ([1c3943f](https://github.com/khiops/lasterm/commit/1c3943f2f651a31762c7fcb55d7a086ea951d75e)), closes [#188](https://github.com/khiops/lasterm/issues/188)
* **hub:** let `lasterm start` honour LASTERM_PORT ([#383](https://github.com/khiops/lasterm/issues/383)) ([5226454](https://github.com/khiops/lasterm/commit/5226454d6875c701164808cf075fdeb67004ac01)), closes [#175](https://github.com/khiops/lasterm/issues/175)
* **hub:** let a served page open a WebSocket back to the hub only ([#375](https://github.com/khiops/lasterm/issues/375)) ([16713a2](https://github.com/khiops/lasterm/commit/16713a2d927f1e2aa3f13fac761090d22f6ad060)), closes [#210](https://github.com/khiops/lasterm/issues/210)
* **hub:** reuse a cached native addon only when its bytes are the embedded ones ([#373](https://github.com/khiops/lasterm/issues/373)) ([ad6a1f2](https://github.com/khiops/lasterm/commit/ad6a1f20ca14fcb563cbe42b97e428e327a7ca5b)), closes [#128](https://github.com/khiops/lasterm/issues/128) [#216](https://github.com/khiops/lasterm/issues/216)
* **protected-fs:** refuse CONIN$ and CONOUT$ as leaf names ([#385](https://github.com/khiops/lasterm/issues/385)) ([25ef27a](https://github.com/khiops/lasterm/commit/25ef27a52aa510709fcb63adecfa33596f6fd114)), closes [#227](https://github.com/khiops/lasterm/issues/227)
* **web:** make a host's image icon a picked image, not a URL a page cannot load ([#389](https://github.com/khiops/lasterm/issues/389)) ([6ee60a8](https://github.com/khiops/lasterm/commit/6ee60a8f67df86e5c9ef48c4c6d8b6b5e4e9f20f)), closes [#208](https://github.com/khiops/lasterm/issues/208)


### Tests

* **agent:** give the daemons the integration tests spawn their own config directory ([#365](https://github.com/khiops/lasterm/issues/365)) ([3e2a484](https://github.com/khiops/lasterm/commit/3e2a484ea95bf70eb2821405286df7b3f4c6c52b))
* **desktop:** let the client close first in the TLS test peers ([#370](https://github.com/khiops/lasterm/issues/370)) ([cfe0973](https://github.com/khiops/lasterm/commit/cfe09737e33cb81564bf60b5f14403b1d81c2cf5)), closes [#349](https://github.com/khiops/lasterm/issues/349)
* **desktop:** run the desktop crate's tests in CI, apart from a running app ([#399](https://github.com/khiops/lasterm/issues/399)) ([4947432](https://github.com/khiops/lasterm/commit/4947432ddea03ecbf2abac1799e3ae0012bfa3d8))
* **hub:** retry removing the Vite proxy fixture's state on Windows ([#377](https://github.com/khiops/lasterm/issues/377)) ([8a0e4ac](https://github.com/khiops/lasterm/commit/8a0e4ac04af4309144ca536cbb856fa731d4f518))
* **hub:** run the vite-proxy fixture hub in the process the test stops ([#392](https://github.com/khiops/lasterm/issues/392)) ([bc6a497](https://github.com/khiops/lasterm/commit/bc6a497ac4952af6de8bb1752f30117eb588cfae))
* **hub:** type-check eight more specs ([#368](https://github.com/khiops/lasterm/issues/368)) ([587ed19](https://github.com/khiops/lasterm/commit/587ed19aba82151c2bcc7f8aa9dd4e0c419bea8a))
* **hub:** type-check twelve more specs ([#367](https://github.com/khiops/lasterm/issues/367)) ([bd02a78](https://github.com/khiops/lasterm/commit/bd02a78d63f128500b4d6002e73cf21a51abea19))
* type-check the last specs and drop the exclusion list ([#369](https://github.com/khiops/lasterm/issues/369)) ([a20e479](https://github.com/khiops/lasterm/commit/a20e479150bb369b6ad0182b95e7eba333efc53b)), closes [#214](https://github.com/khiops/lasterm/issues/214)


### Documentation

* say what the security logging and pairing do today, and mark superseded decisions ([#386](https://github.com/khiops/lasterm/issues/386)) ([48552c8](https://github.com/khiops/lasterm/commit/48552c8c11a4ae0e9022f33cbf3d97bcf693dc3b)), closes [#266](https://github.com/khiops/lasterm/issues/266) [#282](https://github.com/khiops/lasterm/issues/282)
* state macOS as unsupported and retire references to closed issues ([#371](https://github.com/khiops/lasterm/issues/371)) ([475c490](https://github.com/khiops/lasterm/commit/475c49083700a4cf21e9a47eba863c27e0d03d1d)), closes [#224](https://github.com/khiops/lasterm/issues/224)

## [0.10.6](https://github.com/khiops/lasterm/compare/v0.10.5...v0.10.6) (2026-09-19)


### Bug Fixes

* **agent:** locate state and configuration by the hub's rule, or refuse ([#361](https://github.com/khiops/lasterm/issues/361)) ([9d9bf6f](https://github.com/khiops/lasterm/commit/9d9bf6f8303a6e39764b98368796d5b035880efb)), closes [#165](https://github.com/khiops/lasterm/issues/165)
* **hub:** locate state, config and cache through one resolver ([#360](https://github.com/khiops/lasterm/issues/360)) ([4d55d50](https://github.com/khiops/lasterm/commit/4d55d5050b247897ff592a5c375be7e199c1ad60)), closes [#297](https://github.com/khiops/lasterm/issues/297)
* **root:** stop only what the dev scripts started, at the paths the hub uses ([#363](https://github.com/khiops/lasterm/issues/363)) ([28d3e5e](https://github.com/khiops/lasterm/commit/28d3e5e2c787823614a9ef432cf5022d2abb9069)), closes [#161](https://github.com/khiops/lasterm/issues/161) [#173](https://github.com/khiops/lasterm/issues/173)


### Tests

* type-check every spec by default, excluding only today's known failures ([#364](https://github.com/khiops/lasterm/issues/364)) ([eddc3aa](https://github.com/khiops/lasterm/commit/eddc3aada1065ef8d1a84b5cd3296dcfc9581278))

## [0.10.5](https://github.com/khiops/lasterm/compare/v0.10.4...v0.10.5) (2026-09-19)


### Bug Fixes

* **hub:** refuse an unreadable auth.json by name, and test the existing-token path ([#359](https://github.com/khiops/lasterm/issues/359)) ([4b4e6bc](https://github.com/khiops/lasterm/commit/4b4e6bc15b9d39951bf062a701c99af44e942829)), closes [#264](https://github.com/khiops/lasterm/issues/264)
* **root:** build the Rust release artifacts from their lockfiles as committed ([#355](https://github.com/khiops/lasterm/issues/355)) ([e1e2131](https://github.com/khiops/lasterm/commit/e1e213165a86d50db1617ca372757343b93f9dc5)), closes [#180](https://github.com/khiops/lasterm/issues/180)
* **root:** keep the release draft that targets the commit being built ([#356](https://github.com/khiops/lasterm/issues/356)) ([5c592ac](https://github.com/khiops/lasterm/commit/5c592accf1fe35738a8401f2388c636c18067652)), closes [#270](https://github.com/khiops/lasterm/issues/270)


### Tests

* **hub:** give the Windows cmdStop identity test time for its PowerShell query ([#357](https://github.com/khiops/lasterm/issues/357)) ([6bd0d6a](https://github.com/khiops/lasterm/commit/6bd0d6a3d12c470e87d9fcd209ff6474abda901e))

## [0.10.4](https://github.com/khiops/lasterm/compare/v0.10.3...v0.10.4) (2026-09-19)


### Bug Fixes

* **desktop:** build the release without dead-code warnings ([#353](https://github.com/khiops/lasterm/issues/353)) ([121a97b](https://github.com/khiops/lasterm/commit/121a97b31f3dd31460cbe7873ac51820869b3bc8))
* **desktop:** name the cause when a hub peer cannot be reached ([#348](https://github.com/khiops/lasterm/issues/348)) ([a16ab62](https://github.com/khiops/lasterm/commit/a16ab6229a886db670ee9229cf2cd3cda9f4226a))
* **hub:** create the state directory owner-only wherever it is first made ([#352](https://github.com/khiops/lasterm/issues/352)) ([a2d8b2c](https://github.com/khiops/lasterm/commit/a2d8b2c2b759dd4943030b54bb715fa58e39376a)), closes [#237](https://github.com/khiops/lasterm/issues/237)
* **root:** make the local dev and desktop build scripts work again ([#334](https://github.com/khiops/lasterm/issues/334)) ([04ff046](https://github.com/khiops/lasterm/commit/04ff0463d0d8b22533b6955881b394e63911a11b))
* **root:** run the SEA build's tools without a shell ([#354](https://github.com/khiops/lasterm/issues/354)) ([bdd2b0d](https://github.com/khiops/lasterm/commit/bdd2b0d5ac23b453c2ab1b71e9bc0876ae094eea))
* **web:** title the page lasterm before the app sets it ([#345](https://github.com/khiops/lasterm/issues/345)) ([e111105](https://github.com/khiops/lasterm/commit/e11110584343d97e13f60bc9bd6b738b257f5489))


### Tests

* **hub:** keep specs out of the real app data directories on Windows ([#346](https://github.com/khiops/lasterm/issues/346)) ([452b721](https://github.com/khiops/lasterm/commit/452b721e0b1057d655479e275bda47b2925da0bc)), closes [#333](https://github.com/khiops/lasterm/issues/333)
* **hub:** stop the ssh-keys specs failing on malformed generated keys ([#342](https://github.com/khiops/lasterm/issues/342)) ([aba3787](https://github.com/khiops/lasterm/commit/aba3787c0809c889fde30ebda7ed5b1dfac27ff3)), closes [#101](https://github.com/khiops/lasterm/issues/101)
* make the TypeScript suite pass on Windows and run it there in CI ([#351](https://github.com/khiops/lasterm/issues/351)) ([b95b443](https://github.com/khiops/lasterm/commit/b95b443ac47bf9ab27cc3fa56e1d9510c34ca507)), closes [#309](https://github.com/khiops/lasterm/issues/309)
* stop specs assuming POSIX paths and permission bits ([#350](https://github.com/khiops/lasterm/issues/350)) ([6a1670b](https://github.com/khiops/lasterm/commit/6a1670b6707bf83a2cc1951ab7968f90b710bc15))
* stop two relay tests depending on what runs beside them ([#347](https://github.com/khiops/lasterm/issues/347)) ([943ef96](https://github.com/khiops/lasterm/commit/943ef9644dcf8aa72dfd9432ffd60bea4ce9e0cb)), closes [#222](https://github.com/khiops/lasterm/issues/222) [#284](https://github.com/khiops/lasterm/issues/284)

## [0.10.3](https://github.com/khiops/lasterm/compare/v0.10.2...v0.10.3) (2026-09-18)


### Bug Fixes

* **root:** fail the matrix job when the build matrix cannot be read ([#325](https://github.com/khiops/lasterm/issues/325)) ([88c2528](https://github.com/khiops/lasterm/commit/88c2528385e075fd7c1773171981d38f6834a170))
* **root:** let release-please bump both Cargo.lock files ([#327](https://github.com/khiops/lasterm/issues/327)) ([5bc2c2d](https://github.com/khiops/lasterm/commit/5bc2c2de47fe3c08343224de97a660d1dc2b4cc3))
* **root:** pass release builds through artifacts, and publish from one job ([#315](https://github.com/khiops/lasterm/issues/315)) ([6d5be40](https://github.com/khiops/lasterm/commit/6d5be40e50ad56ea2b78e3d1967ce9a3aee893d4))


### CI/CD

* remove cleanup-caches.yml ([#328](https://github.com/khiops/lasterm/issues/328)) ([17d79df](https://github.com/khiops/lasterm/commit/17d79df78a741922b75cb69d6e80a661221a6c05))

## [0.10.2](https://github.com/khiops/lasterm/compare/v0.10.1...v0.10.2) (2026-09-18)


### Bug Fixes

* **hub:** accept SSH key paths on a Windows hub ([#311](https://github.com/khiops/lasterm/issues/311)) ([8b70679](https://github.com/khiops/lasterm/commit/8b706791ff18a2ee61795aefbce3033df8f34177))

## [0.10.1](https://github.com/khiops/lasterm/compare/v0.10.0...v0.10.1) (2026-09-18)


### Bug Fixes

* **root:** collect hub candidates by glob, and strip jq's CR with tr ([#308](https://github.com/khiops/lasterm/issues/308)) ([7d51cfb](https://github.com/khiops/lasterm/commit/7d51cfb24dea6030d8ac68fddf51f678d56a956e))
* **root:** make the hub resolver's failure diagnosable from its own run ([#307](https://github.com/khiops/lasterm/issues/307)) ([f840df5](https://github.com/khiops/lasterm/commit/f840df5432355223c223e06db1410367fce5f144))
* **root:** strip the CR jq leaves on the Windows runner's pattern lists ([#305](https://github.com/khiops/lasterm/issues/305)) ([5a927bd](https://github.com/khiops/lasterm/commit/5a927bd462b7f9ee9cfb4acdbccc282f44680e4c))

## [0.10.0](https://github.com/khiops/lasterm/compare/v0.9.1...v0.10.0) (2026-09-18)


### Features

* **root:** declare what each release target ships, and resolve to exactly that ([#303](https://github.com/khiops/lasterm/issues/303)) ([37e8dc4](https://github.com/khiops/lasterm/commit/37e8dc49c537850d3f250afcc6110dfbecbedd55))


### Tests

* **agent:** stop two tests failing on their environment instead of the code ([#301](https://github.com/khiops/lasterm/issues/301)) ([9f604b0](https://github.com/khiops/lasterm/commit/9f604b043cc0f335f129ba3ee8a6716c8c29161e))


### CI/CD

* allow Release Please to be run manually ([#299](https://github.com/khiops/lasterm/issues/299)) ([5e8a0e0](https://github.com/khiops/lasterm/commit/5e8a0e00079ac48893e9dbce9a5596c0d23870d5))

## [0.9.1](https://github.com/khiops/lasterm/compare/v0.9.0...v0.9.1) (2026-09-06)


### Bug Fixes

* **desktop:** sync Cargo.lock with the 0.9.0 manifest version ([2bc75a4](https://github.com/khiops/lasterm/commit/2bc75a4bc831bfd5a0e128f36bef808223107345))
* **hub:** restoring an unset environment variable stored the string "undefined" ([#279](https://github.com/khiops/lasterm/issues/279)) ([dd0dddc](https://github.com/khiops/lasterm/commit/dd0dddc100b5a947e56a2984de3949c7001a8923))
* **root:** freeze the release commit once, so every job builds the same source ([#276](https://github.com/khiops/lasterm/issues/276)) ([4d61c09](https://github.com/khiops/lasterm/commit/4d61c09b3276cd06259eb10c1cbee266919e10f5))
* **root:** pin every action to a commit, and add the config that keeps them current ([#290](https://github.com/khiops/lasterm/issues/290)) ([fec8ce0](https://github.com/khiops/lasterm/commit/fec8ce0273f413dd91fb59f8d6b16b1fa51b4278))
* **root:** refuse to build onto a release that is already published ([#294](https://github.com/khiops/lasterm/issues/294)) ([dc05aff](https://github.com/khiops/lasterm/commit/dc05aff1770b9b0d01af85dfcaeb7a9bf8e9df4f))
* **root:** resolve the release commit in the matrix job, and grant release-write per job ([#285](https://github.com/khiops/lasterm/issues/285)) ([47b8327](https://github.com/khiops/lasterm/commit/47b8327f2fcd459fe53a75dfa0552b76a78ac814))
* **root:** stop running third-party build code with a write-capable token ([#287](https://github.com/khiops/lasterm/issues/287)) ([a77129e](https://github.com/khiops/lasterm/commit/a77129e2aa5f86e7e5d61f3a1e63b76467cd0d9b)), closes [#286](https://github.com/khiops/lasterm/issues/286)

## [0.9.0](https://github.com/khiops/lasterm/compare/v0.8.0...v0.9.0) (2026-08-08)


### Features

* **desktop:** bring the running window back instead of starting a second process ([7042569](https://github.com/khiops/lasterm/commit/7042569a24b8b728fd798a0fd8a5d4be9a38cac0)), closes [#197](https://github.com/khiops/lasterm/issues/197)


### Bug Fixes

* **agent:** drop the lock assertion that covered a path production never takes ([aeaf4a6](https://github.com/khiops/lasterm/commit/aeaf4a66359ca02b8466b3b1bb397822d4fba926)), closes [#139](https://github.com/khiops/lasterm/issues/139)
* **desktop:** talk only to the hub we launched, at the address it bound ([c26dfc8](https://github.com/khiops/lasterm/commit/c26dfc8748a6a0b8014bace0f1c8dd757a7de6da)), closes [#171](https://github.com/khiops/lasterm/issues/171) [#170](https://github.com/khiops/lasterm/issues/170) [#175](https://github.com/khiops/lasterm/issues/175)

## [0.8.0](https://github.com/khiops/lasterm/compare/v0.7.0...v0.8.0) (2026-08-07)


### ⚠ BREAKING CHANGES

* the executables, CLI command, environment variables, HTTP headers, application identifier, package scope and the config and state directories are all renamed. An existing installation is detected and refused rather than silently presented as empty.

### Bug Fixes

* **root:** take the published fixes for four advisories, on the supported majors ([f384aa7](https://github.com/khiops/lasterm/commit/f384aa7ec766c489a54030d823d6f6c3cc222176))


### Refactoring

* rename termora to lasterm, and refuse to start beside the old install ([117d9dc](https://github.com/khiops/lasterm/commit/117d9dcb43d25364c6c56db7c347a2c44a3afd0e)), closes [#166](https://github.com/khiops/lasterm/issues/166) [#167](https://github.com/khiops/lasterm/issues/167) [#158](https://github.com/khiops/lasterm/issues/158)


### Documentation

* say which hub a client drives, and what local means ([2eecbd5](https://github.com/khiops/lasterm/commit/2eecbd51818c7e6673e2dab3750cc9b17b0a6e76))
* say why quitting kills process trees when an API already exists ([debcfe1](https://github.com/khiops/lasterm/commit/debcfe1d9af9b4a29dcf67db3840e227a5a0c4a3))
* trim the process-tree rationale back under the line budget ([4eb4c21](https://github.com/khiops/lasterm/commit/4eb4c21f6d607be0812d5333f4d042e1c28d80df))


### CI/CD

* run the built hub before publishing it, and check what it printed ([#159](https://github.com/khiops/lasterm/issues/159)) ([29e9f53](https://github.com/khiops/lasterm/commit/29e9f53fb8df801fe6a5b8db0cf906f2f0101e88)), closes [#144](https://github.com/khiops/lasterm/issues/144)

## [0.7.0](https://github.com/khiops/lasterm/compare/v0.6.0...v0.7.0) (2026-08-04)


### Features

* **agent:** end a terminal's whole workload, not just its shell ([#115](https://github.com/khiops/lasterm/issues/115)) ([78351a2](https://github.com/khiops/lasterm/commit/78351a2306c73d2f81804fee2dba249a51378eb5))
* **agent:** publish who the daemon is, and let it be asked to stop ([#123](https://github.com/khiops/lasterm/issues/123)) ([9833e11](https://github.com/khiops/lasterm/commit/9833e1105dba3e4160c251bdfd39d50a6dadfa47))
* **agent:** tear down terminals when the daemon is asked to stop ([#118](https://github.com/khiops/lasterm/issues/118)) ([023c3a3](https://github.com/khiops/lasterm/commit/023c3a300cfd562432b13fa2ccf12c25a5898320))
* **desktop:** keep the updater out of Store builds, record its public key ([#112](https://github.com/khiops/lasterm/issues/112)) ([3626f92](https://github.com/khiops/lasterm/commit/3626f92d3591ab81afe96059ba74955f5cddd1fd))
* **desktop:** the close preference moves where the gestures arrive ([#137](https://github.com/khiops/lasterm/issues/137)) ([36cb07f](https://github.com/khiops/lasterm/commit/36cb07fbb9b4add08072fa2b651ad063e7180c16))
* **desktop:** the gestures quit, and one place decides it ([#138](https://github.com/khiops/lasterm/issues/138)) ([fdb8fc6](https://github.com/khiops/lasterm/commit/fdb8fc67d943099f55abcdb022842d633d4febfa))
* **hub:** let the hub quit — stop reviving, stop the agent, stop itself ([#126](https://github.com/khiops/lasterm/issues/126)) ([11a7055](https://github.com/khiops/lasterm/commit/11a70551cf3530e00fc0d25d529312d41cd87566))
* **hub:** make a second hub impossible, with a lock the kernel releases ([#133](https://github.com/khiops/lasterm/issues/133)) ([014e3f2](https://github.com/khiops/lasterm/commit/014e3f22d06d9dad39dd24de34ba713f396e8d16))
* **hub:** quit ends everyone's terminals, so it asks first ([#135](https://github.com/khiops/lasterm/issues/135)) ([0dc17e0](https://github.com/khiops/lasterm/commit/0dc17e0f2248062a7f02c990f76a703fd65e0d77))


### Documentation

* ask a local agent to stop with the OS, not with a protocol message ([40d2b59](https://github.com/khiops/lasterm/commit/40d2b59cdcc58d34063a344856266a1091a8816e))
* mark the quit lifecycle plan as canonical ([7af2b75](https://github.com/khiops/lasterm/commit/7af2b75011562cd9f63ca4747bb8a20ab0c455ea))
* narrow the update flow's Unix teardown promise to the process group ([5eefa5c](https://github.com/khiops/lasterm/commit/5eefa5cf9d54de0622f453d06920aae4c3077cae))
* **plans:** stop promising that logging out quits lasterm ([9407c2c](https://github.com/khiops/lasterm/commit/9407c2c88a03589b00aba2f2546ae09de4029637))
* put the no-relaunch latch in the hub and give it all three paths ([53f51bb](https://github.com/khiops/lasterm/commit/53f51bbf15948b598e2da125e4e4a217d2fc0bf8))
* spec the in-app update flow ([2b16a8c](https://github.com/khiops/lasterm/commit/2b16a8c03df6cb3d4118b082e816fb53e5ee27c6))


### CI/CD

* run the Rust tests on Windows, and make them pass there ([#120](https://github.com/khiops/lasterm/issues/120)) ([1eaf1c9](https://github.com/khiops/lasterm/commit/1eaf1c931ed05424064733798cb41a7d2b3bff81))

## [0.6.0](https://github.com/khiops/lasterm/compare/v0.5.0...v0.6.0) (2026-07-31)


### Features

* **desktop:** clean shutdown / quit lifecycle ([#94](https://github.com/khiops/lasterm/issues/94)) ([#104](https://github.com/khiops/lasterm/issues/104)) ([3ab91f5](https://github.com/khiops/lasterm/commit/3ab91f5d10ebcd25d1fd411f48a5a62fcd9bae51))
* **desktop:** Microsoft Store MSIX packaging in CI (MakeAppx) ([#106](https://github.com/khiops/lasterm/issues/106)) ([d98332b](https://github.com/khiops/lasterm/commit/d98332b69d471a081c779138161455bb80872493))


### CI/CD

* pass the desktop deny.toml as a global cargo-deny option ([#109](https://github.com/khiops/lasterm/issues/109)) ([2753165](https://github.com/khiops/lasterm/commit/2753165516f9a9b7798d5688692100ad92ad5a26))

## [0.5.0](https://github.com/khiops/lasterm/compare/v0.4.0...v0.5.0) (2026-06-18)


### Features

* GUI agent manager (list / fetch / prune / import) ([#97](https://github.com/khiops/lasterm/issues/97)) ([86e6e50](https://github.com/khiops/lasterm/commit/86e6e502cef942720a4664ba843281637108a87f))


### Bug Fixes

* **desktop:** window transparency on Windows ([#102](https://github.com/khiops/lasterm/issues/102)) ([fb533ab](https://github.com/khiops/lasterm/commit/fb533ab7b86f708dda907ef4b78d84d4cc031f77))
* signal a successful agent re-deploy as an AGENT_SYNCED info event, not an error ([#99](https://github.com/khiops/lasterm/issues/99)) ([#103](https://github.com/khiops/lasterm/issues/103)) ([2828cdf](https://github.com/khiops/lasterm/commit/2828cdfadfea9efcb05c042e82353f08413b97d0))


### Documentation

* document the agent binary distribution model (bundle local, fetch remote) ([#91](https://github.com/khiops/lasterm/issues/91)) ([2339df6](https://github.com/khiops/lasterm/commit/2339df69b46f62d9cccea6e8ce21b4af6ac3823c))

## [0.4.0](https://github.com/khiops/lasterm/compare/v0.3.4...v0.4.0) (2026-06-16)


### Features

* **hub:** populate agent cache from GitHub Releases + version-aware deploys ([#77](https://github.com/khiops/lasterm/issues/77)) ([#89](https://github.com/khiops/lasterm/issues/89)) ([46b3998](https://github.com/khiops/lasterm/commit/46b39981642e387acc51d0f705805083af00e5f2))


### Refactoring

* **agent:** consume async-xpty from its own repo ([#87](https://github.com/khiops/lasterm/issues/87)) ([#88](https://github.com/khiops/lasterm/issues/88)) ([a2d0ee6](https://github.com/khiops/lasterm/commit/a2d0ee6f92b08ed2ee12d4b51447698eab79e4cf))


### CI/CD

* **release:** bump minor for feat in pre-1.0 (drop bump-patch-for-minor-pre-major) ([#90](https://github.com/khiops/lasterm/issues/90)) ([cc7c221](https://github.com/khiops/lasterm/commit/cc7c2218b00c8e7102f53445fb38ff43a51c189f))
* **release:** plain version tags and windows-only hub/desktop builds ([#75](https://github.com/khiops/lasterm/issues/75)) ([d8314a7](https://github.com/khiops/lasterm/commit/d8314a7906e9d141162d0810b3dab97daa97770f))

## [0.3.4](https://github.com/khiops/lasterm/compare/termora-v0.3.3...termora-v0.3.4) (2026-06-11)


### Bug Fixes

* **root:** sync lockfile specifier for @tauri-apps/plugin-shell floor ([ad56bbe](https://github.com/khiops/lasterm/commit/ad56bbe7331c419e73a2831ceffdca2ad86c231e))

## [0.3.3](https://github.com/khiops/lasterm/compare/termora-v0.3.2...termora-v0.3.3) (2026-06-11)


### Features

* **agent,scripts:** Agent SEA binary packaging pipeline (Blocks 1-3) ([a0c66ab](https://github.com/khiops/lasterm/commit/a0c66ab0d719efbeab94e29efbccdfe196c7191b))
* **agent:** add daemon mode with UDS socket server and output buffer ([9a2355f](https://github.com/khiops/lasterm/commit/9a2355f022e5baccc09f9bb53c5e3a8f5a1f01be))
* **agent:** implement Block 1.2 — Agent Core PTY manager and protocol handler ([26a48a1](https://github.com/khiops/lasterm/commit/26a48a176d7a5b78812406d62d15bdc8782df2f4))
* **agent:** implement Block 3.1 — xterm.js headless terminal + SNAPSHOT handler ([5cd87b1](https://github.com/khiops/lasterm/commit/5cd87b1ec713ab079d11df973c57efb4fe4a883a))
* **agent:** Rust agent rewrite — async-xpty crate + nexterm-agent binary ([957fdfc](https://github.com/khiops/lasterm/commit/957fdfc5794d7011e9274e3728796fa9928717f0))
* **agent:** standalone agent daemon with UDS/named pipe transport ([cd6e146](https://github.com/khiops/lasterm/commit/cd6e146c4874dc7b5add9c3d85184cf6dff6d016))
* **all:** build versioning — /api/health version field + About modal ([c49eb3b](https://github.com/khiops/lasterm/commit/c49eb3b0e8f746656aedddddfd0d31b5a597130e))
* build matrix refactoring — unified scripts, Rust agent, dead code cleanup ([b0d30f2](https://github.com/khiops/lasterm/commit/b0d30f2811cc57ba6812710841d42e9876dd42ca))
* build versioning, optional shell/cwd, default profile, last-profile guard ([2e0bed5](https://github.com/khiops/lasterm/commit/2e0bed532974655945dd851416c62784fcd2485f))
* **build:** cross-build SEA for Windows from Linux ([c0f18fe](https://github.com/khiops/lasterm/commit/c0f18fe6b464a71fcef67ef35302f66dcce83fd0))
* **ci:** rewrite build pipeline — matrix-driven, script-based, Rust agent ([d9c557c](https://github.com/khiops/lasterm/commit/d9c557c00c99154efdd7a81027b7a3572de6a088))
* **desktop,web:** window translucency + background modes ([#58](https://github.com/khiops/lasterm/issues/58)) ([#59](https://github.com/khiops/lasterm/issues/59)) ([19d1d32](https://github.com/khiops/lasterm/commit/19d1d32f89437bf4d9e8d4312fe44fe215862278))
* **desktop:** custom NSIS installer with component selection + skip SEA tests locally ([fc5ff7f](https://github.com/khiops/lasterm/commit/fc5ff7f3fafe19a614d1b580a10038a8b619c23c))
* **desktop:** dynamic hub port — detect existing hub via runtime.json, skip spawn if alive ([dfb15c2](https://github.com/khiops/lasterm/commit/dfb15c238238488bbf3e286e20da041180a9ee61))
* **desktop:** probe default port 4100 before sidecar spawn ([d4a05e1](https://github.com/khiops/lasterm/commit/d4a05e185918ce515dcb3c428cadb38b52d980e7))
* **desktop:** Tauri v2 desktop app with custom titlebar, auto-auth, hybrid dev/build mode ([6cdb63a](https://github.com/khiops/lasterm/commit/6cdb63a5194f3acdb807b6a04f36c8c8d126236e))
* font picker + per-terminal profiles + bell unification ([17c590b](https://github.com/khiops/lasterm/commit/17c590b93a324c91a495a990312712278306cbdf))
* **hub,scripts:** complete packaging pipeline — Hub SEA, agent deploy, CI release workflow ([22e53c2](https://github.com/khiops/lasterm/commit/22e53c2f0267375f779e578d71610053b50c220a))
* **hub,shared,agent,web:** UX-02 Terminal Title — OSC 0/2 dynamic titles ([0a3d4a0](https://github.com/khiops/lasterm/commit/0a3d4a02ea3de6b523e95a987898aa5a9e7451da))
* **hub,web,shared,agent:** UX-01 tab actions, split panes, welcome tab ([779ecab](https://github.com/khiops/lasterm/commit/779ecab0222ead403859a3af5b877ba77d832137))
* **hub,web,shared:** SC-23 host groups as first-class DB entities ([47b03c9](https://github.com/khiops/lasterm/commit/47b03c949279369a7e40e4ab05054c17752fddc8))
* **hub,web,shared:** SC-23 host groups as first-class DB entities ([a80c245](https://github.com/khiops/lasterm/commit/a80c24578495942461d6e01a5ee00f8f4437a3f4))
* **hub+agent:** unified per-channel logging + Windows daemon mode ([78ea1b9](https://github.com/khiops/lasterm/commit/78ea1b9c2987b80093926ba2ecd4bc8977b847ac))
* **hub:** add agent launcher for daemon auto-start and reconnect ([ca0ff11](https://github.com/khiops/lasterm/commit/ca0ff11b500d347461ce79d02dc222d7790aaa2b))
* **hub:** add daemon integration tests and session-manager daemon path ([688d0e7](https://github.com/khiops/lasterm/commit/688d0e727ae7e75ab2865e2f479c4af86aabcaa0))
* **hub:** add NextermAgent class for daemon socket connections ([b7198e5](https://github.com/khiops/lasterm/commit/b7198e55899ecc55f3de3398571af474cd527201))
* **hub:** add waitForChannelState() for daemon reconnect reconciliation ([af7c8c1](https://github.com/khiops/lasterm/commit/af7c8c1e11e0fa93a0de535ab46f045247ed8a7f))
* **hub:** auto-detect shells on first startup + Windows Terminal import + /etc/shells parsing ([8bb4fcf](https://github.com/khiops/lasterm/commit/8bb4fcfb80139a5bcb2adc9d4aeecb357d2b45c1))
* **hub:** DELETE /api/fonts/:family — delete font by family name ([e94805b](https://github.com/khiops/lasterm/commit/e94805b267052e72da1f749e24544ea20baa7e35))
* **hub:** implement Block 0.3 — SQLite storage layer ([414ad08](https://github.com/khiops/lasterm/commit/414ad08652f6ea1daea2c189a65928815ba7a935))
* **hub:** implement Block 1.5 — WebSocket transport ([ee2a222](https://github.com/khiops/lasterm/commit/ee2a2228478f0a62e98b750d9a98d9b919560a8d))
* **hub:** implement Block 2.1 — SSH connector via ssh2 ([b2d2a99](https://github.com/khiops/lasterm/commit/b2d2a998201cbc74cc53188c4ff9a6974e97ed38))
* **hub:** implement Block 2.2 — session state machine + DB persistence ([190423d](https://github.com/khiops/lasterm/commit/190423d9c23070b48bc2d03a348986a7296ddf2b))
* **hub:** implement Block 2.3 — REST API for hosts, sessions, channels ([1346457](https://github.com/khiops/lasterm/commit/13464571df2563e62534c3921852ab46410bda28))
* **hub:** implement Block 3.2 — snapshot scheduler ([87f21eb](https://github.com/khiops/lasterm/commit/87f21eb636fd794828c47312c95cec70bd32a03e))
* **hub:** implement Block 4.1 — Token Auth ([247a24b](https://github.com/khiops/lasterm/commit/247a24bd439fc274dc083b1161437970f6079e50))
* **hub:** implement M3 — Session Persistence ([901890c](https://github.com/khiops/lasterm/commit/901890cfef0431843677c738eea950d9799037fa))
* **hub:** implement M4 — Multi-Client auth, pairing, write-lock ([c03824a](https://github.com/khiops/lasterm/commit/c03824afba70164a437bc944946396f1c3d11b16))
* **hub:** per-host launch profiles from remote agent HELLO shells + SSH fallback ([c34f3c6](https://github.com/khiops/lasterm/commit/c34f3c620ad03d8aa8d751a1f96a266616168734))
* **hub:** POST /api/fonts — font upload with MIME validation ([5eb75c5](https://github.com/khiops/lasterm/commit/5eb75c59c1d5eca9e2fe92b707675b61a98de099))
* **hub:** SSH key browse API — list, upload, delete keys in ~/.ssh ([b4cde96](https://github.com/khiops/lasterm/commit/b4cde96646738c5854d1e682de4ea1c0bc8c7c13))
* **hub:** zero_conf port retry on EADDRINUSE ([3411698](https://github.com/khiops/lasterm/commit/341169827361d8a94e3f1b0fad47089cdb3c31bc))
* launch profiles — named terminal configurations with elevation ([#10](https://github.com/khiops/lasterm/issues/10)) ([e346eb4](https://github.com/khiops/lasterm/commit/e346eb4f59534c8a0dc5b31c1a244eb0406073c6))
* **logging:** configurable format (text|jsonl) + unified hub/agent log config ([#51](https://github.com/khiops/lasterm/issues/51)) ([07bef75](https://github.com/khiops/lasterm/commit/07bef75b44552071cb6c045f6ead0d9ebfc85fe2))
* remote agent auto-deploy with SHA256 integrity + binary TOFU ([#21](https://github.com/khiops/lasterm/issues/21)) ([99bb27d](https://github.com/khiops/lasterm/commit/99bb27d81fa29fe3b3a39a9ddc04d7502a6707aa))
* **root:** add channel deletion endpoint and tab bar scroll ([ce54568](https://github.com/khiops/lasterm/commit/ce54568aff9d2472cb5e2210b01c684066b19b4a))
* **root:** Block 0.1 — monorepo init with pnpm workspaces, TypeScript strict, biome, vitest ([f7daa3d](https://github.com/khiops/lasterm/commit/f7daa3dd69efaea285210f3a2aa61ca107faf0d6))
* **root:** block 0.4 — dev tooling + CI ([ba987ac](https://github.com/khiops/lasterm/commit/ba987ace79bea6ac3cc3d9cd79ff1c4a8d4f21bd))
* **root:** implement editable channel names ([6820038](https://github.com/khiops/lasterm/commit/68200389ee5696d94c63f2dd2b931ade290f7fcb))
* **root:** implement M5 — Polish: UI, config, CLI, onboarding ([097e585](https://github.com/khiops/lasterm/commit/097e58569af74920dcc124654f134c6ff47894f9))
* **root:** implement session persistence across hub restarts ([a5574f2](https://github.com/khiops/lasterm/commit/a5574f22a699b46c0010258f2b62b299400b4d08))
* **root:** M0 Foundation — monorepo, shared types, storage, dev tooling ([facdc74](https://github.com/khiops/lasterm/commit/facdc745c337f21f2e5b1e7aa896ddfe70db100c))
* **root:** server-side channel group persistence + bug fixes ([90f32c8](https://github.com/khiops/lasterm/commit/90f32c84b317cda45d149314991b39a41ecf2f57))
* **scripts:** add build-agent.sh/.ps1 — unified Rust agent build script ([bf216f9](https://github.com/khiops/lasterm/commit/bf216f9c1c2d59b71481c58997fa88431fcfcedc))
* **scripts:** add build-desktop.sh/.ps1 — unified desktop orchestrator ([bf29b39](https://github.com/khiops/lasterm/commit/bf29b39e62522dc070f52c34fc1bcd47c20554b8))
* **scripts:** add build-hub.sh/.ps1 — unified hub SEA build script ([726e701](https://github.com/khiops/lasterm/commit/726e7017b04455204d67e7d721f871787303181d))
* **scripts:** add build-web.sh/.ps1 — unified web build script ([aff0c33](https://github.com/khiops/lasterm/commit/aff0c33d60bb6352d815d47ca7451f8f91375d27))
* **scripts:** add NEXTERM_* env var support to SEA packaging scripts ([fa1587d](https://github.com/khiops/lasterm/commit/fa1587dc2e6bfdaddf47b7565c4c69b4b09b5631))
* **scripts:** add Windows dev scripts, switch to Rust agent daemon ([f63acee](https://github.com/khiops/lasterm/commit/f63acee0410a117b447dd1a717a8e618d63cf676))
* Settings Panel — Config Cascade UI (UX-09) ([#3](https://github.com/khiops/lasterm/issues/3)) ([82d89c2](https://github.com/khiops/lasterm/commit/82d89c2e50604a984572f9d4a0dab468433d72dd))
* **shared,agent,hub:** UX-05 blocks 1-3 — BELL/NOTIFICATION protocol, agent detection, hub routing ([17ddc36](https://github.com/khiops/lasterm/commit/17ddc3605b7959c7925d699ec152d2c761abe8c4))
* **shared,hub,web:** implement UX-06 theming & color schemes ([e5580ea](https://github.com/khiops/lasterm/commit/e5580ea442788f3d38b065e524b47bf24c2790ff))
* **shared,hub:** UX-03 blocks 1-3 — host management backend ([86c738e](https://github.com/khiops/lasterm/commit/86c738e63cb731f5548ca18d7cba26c8032d27e1))
* **shared,web,hub:** UX-07 host customization & visual profiles ([a0826fc](https://github.com/khiops/lasterm/commit/a0826fc7e8e58a1f20a13195e77787b1a31a00bb))
* **shared,web:** unify bell audio — 3 modes (mute/system/custom) per-cascade ([2bf6c5d](https://github.com/khiops/lasterm/commit/2bf6c5d47b60f50a5a913ea68cd7b6067b0a87c3))
* **shared:** add socket path utilities and agent config parser ([c32f22c](https://github.com/khiops/lasterm/commit/c32f22cdea6e997f8eebe4a11fc77a95dbbf12a0))
* SSH key picker with browse, upload, and metadata ([20e56df](https://github.com/khiops/lasterm/commit/20e56df4429b20f1e7939f90ed11c806752e1478))
* **web,hub,shared:** UX-04 scrollback search — SearchAddon, overlay, multi-pane, history ([3a9b568](https://github.com/khiops/lasterm/commit/3a9b568f91be630237eab84d4bf449a01c5d8cc7))
* **web:** add semantic badge color CSS vars to theme system ([d887165](https://github.com/khiops/lasterm/commit/d88716507e82b7121b6023d30e5a7c0734034a51))
* **web:** bell badge flashes briefly on active tab before auto-clear ([1bc7f77](https://github.com/khiops/lasterm/commit/1bc7f77b68192fd5516942e0e08536501bdce79d))
* **web:** bellBadge setting — toggle notification badge per terminal ([dceb421](https://github.com/khiops/lasterm/commit/dceb42108753ed2577d9f20fe546e716bcc42d38))
* **web:** dead channel shows snapshot behind overlay + seamless restart ([6db69bc](https://github.com/khiops/lasterm/commit/6db69bc0e289284341a241c161b463e2d7ac0825))
* **web:** FontCard component with preview and inline delete ([40f785f](https://github.com/khiops/lasterm/commit/40f785f32e87a5e13d996943acd16d2f6b8e76a0))
* **web:** FontPicker modal with upload, delete, and drag & drop ([bbcb04b](https://github.com/khiops/lasterm/commit/bbcb04bc5b8a9313201b124e45a38fffb778159c))
* **web:** implement Block 4.4 — Multi-Client UX ([3cd6829](https://github.com/khiops/lasterm/commit/3cd68291028e7297fab1549b9ce4b1f43b607948))
* **web:** implement Blocks 1.6+1.7 — Vue 3 UI shell + xterm.js integration ([27ac47d](https://github.com/khiops/lasterm/commit/27ac47d64ff722b08ca4040c0a9e17349fd11a91))
* **web:** integrate FontPicker into settings via 'font' control type ([894a683](https://github.com/khiops/lasterm/commit/894a6839d7c45209ede618a004dc19a6cc8ff0b4))
* **web:** integrate SshKeyPicker Browse button in HostModal ([b843c56](https://github.com/khiops/lasterm/commit/b843c56c79548652a03ad1768a0644f774b31381))
* **web:** replace system dialogs with GroupActionDialog component ([73336ae](https://github.com/khiops/lasterm/commit/73336ae8a7c433198d66dd558172f3aff5d14cf6))
* **web:** SC-21 tab DnD reorder in tab bar ([#7](https://github.com/khiops/lasterm/issues/7)) ([1efd219](https://github.com/khiops/lasterm/commit/1efd219a4c1e686a277e989ffc867b756a9c67af))
* **web:** SshKeyCard component with metadata badges and inline delete ([e7ce135](https://github.com/khiops/lasterm/commit/e7ce135920956cbea893c49244bc5ef492589ac3))
* **web:** SshKeyPicker modal with browse, upload, and breadcrumb navigation ([a943bb6](https://github.com/khiops/lasterm/commit/a943bb6e805fab240969c49d945891a871c22c56))
* **web:** toast notifications for SSH/SPAWN errors — no more silent timeouts ([7e47714](https://github.com/khiops/lasterm/commit/7e47714d5ca17a56ca358473952f91ad574d86d6))
* **web:** useFontDrop composable for drag & drop font upload ([bd3c232](https://github.com/khiops/lasterm/commit/bd3c2322b464aa4b699e475ec5dc1a33f0a6f9e2))
* **web:** UX-03 blocks 4-7 — host rail, modal, context menus, batch import ([a23f1ad](https://github.com/khiops/lasterm/commit/a23f1add180286b3024d0f010664a58234d657ef))
* **web:** UX-05 blocks 4-7 — notification store, badges, desktop notifications, unread bar ([7299432](https://github.com/khiops/lasterm/commit/7299432ebdf80727df29cfddeeb162c684894979))
* **web:** UX-11 Connection Experience — 6 blocks + user feedback ([81acf56](https://github.com/khiops/lasterm/commit/81acf565ddd6d2ebc63fef6db4fcde2ba7c7fd61))
* **web:** wallpaper drag&drop upload + fix(hub): index.html no-cache ([#55](https://github.com/khiops/lasterm/issues/55)) ([0bb5238](https://github.com/khiops/lasterm/commit/0bb52382b3223c51c4a37ef42ce0416a9c10efb5))
* **web:** window-wide wallpaper driven by the active pane's scope ([#57](https://github.com/khiops/lasterm/issues/57)) ([0f5a4db](https://github.com/khiops/lasterm/commit/0f5a4dbd6b647c33b3f84fbb3427fb12f1b5e5f2))


### Bug Fixes

* **agent,web:** replace wmic with native Windows API + clear stale channel state on startup ([decdc8d](https://github.com/khiops/lasterm/commit/decdc8d14d1ca27d8d88f2ed8870d78e08d7ddc7))
* **agent:** add --stdio/--buffer CLI flags, remove inheritable pipe handles ([a832f24](https://github.com/khiops/lasterm/commit/a832f2408d7113ddccbaeb6224e89b750ac198aa))
* **agent:** ConPTY cwd fix + wire Windows spawn dispatch ([fad67fb](https://github.com/khiops/lasterm/commit/fad67fbcb5cf96f53e2c015bff39a372d277cfed))
* **agent:** ConPTY deadlock + shell exit 0 on Windows daemon mode ([45b64e9](https://github.com/khiops/lasterm/commit/45b64e91eb9b0d598a37514435323ed06b9c7593))
* **agent:** ConPTY env block — ensure System32 on PATH, fix STATUS_DLL_NOT_FOUND ([a3860bb](https://github.com/khiops/lasterm/commit/a3860bbe319b632e138898b64f3b1a86a54e864c))
* **agent:** ConPTY fully working — HPCON passed as value not pointer ([e2898f5](https://github.com/khiops/lasterm/commit/e2898f52987841ebc606b981872ce5962eb5d7d4))
* **agent:** ConPTY reader/writer initialized at spawn — cmd.exe stays alive ([1d2f755](https://github.com/khiops/lasterm/commit/1d2f7552c3294ec996b8b7f6dbc8811c260318de))
* **agent:** embed conpty.node in SEA build — use modern conpty API on Windows 10+ ([6c3d6d5](https://github.com/khiops/lasterm/commit/6c3d6d5c571e85a8c597bc47d2817f1a5e347e2c))
* **agent:** embed winpty.dll + winpty-agent.exe in SEA for Windows pty support ([5b23859](https://github.com/khiops/lasterm/commit/5b238596f8c67d858030823d3e78f4842073b4c0))
* **agent:** emit SPAWN_OK before starting the PTY reader task ([ee95f84](https://github.com/khiops/lasterm/commit/ee95f84597956c884197a29c93c71087abe8bd86))
* **agent:** extract winpty.dll BEFORE pty.node dlopen in SEA bootstrap banner ([033f67a](https://github.com/khiops/lasterm/commit/033f67a9e2517cf76d425f3113145ad5bf875421))
* **agent:** fix clippy 1.94 Windows-only warnings (io::Error::other, needless_return, doc comment) ([94cf12e](https://github.com/khiops/lasterm/commit/94cf12e8baeaa7a7bf981119b9627f4868fa6688))
* **agent:** force useConpty:false in SEA mode — only winpty pty.node is embedded ([64a0880](https://github.com/khiops/lasterm/commit/64a0880b0dc521d1ed343f76609656dbf56a3d1e))
* **agent:** prepend SEA cache dir to PATH so winpty.dll is found by Windows DLL loader ([9271e79](https://github.com/khiops/lasterm/commit/9271e791f287e84a9fcdd01ff4eb1de9d682d1f2))
* **agent:** prevent ConPTY stdout leak by clearing HANDLE_FLAG_INHERIT ([c6282bb](https://github.com/khiops/lasterm/commit/c6282bb4cc25dcc838ea84d8be18e33c18bf4c89))
* **agent:** revert to useConpty:false in SEA — conpty.node hangs on Windows, keep winpty until validated ([9254e3d](https://github.com/khiops/lasterm/commit/9254e3d8820faf0917224d13c93eb544cc40f30e))
* **agent:** search winpty files in prebuilds/ too (not just build/Release/) ([32201a0](https://github.com/khiops/lasterm/commit/32201a06fcc18ec9bc66f7ac22e6e8238d6d4931))
* **agent:** signal number-to-name mapping in CHANNEL_EXIT + M1 review backlog ([fd3193d](https://github.com/khiops/lasterm/commit/fd3193d857fcb2910df632111f636d9d6671075c))
* **agent:** use is_null() for HANDLE comparison on Windows MSVC ([ebc7eac](https://github.com/khiops/lasterm/commit/ebc7eac43b8b4aeef4f45b567735ea8191bbcb2e))
* **agent:** Windows cross-compilation errors in async-xpty + daemon cfg guard ([eed7e17](https://github.com/khiops/lasterm/commit/eed7e17e13f51c53abfcc5ea5d73678e961b5a48))
* **ci:** build shared package before web UI ([ae59325](https://github.com/khiops/lasterm/commit/ae593250061a0b13a51fe9792ec5aebb68a34cec))
* **ci:** exclude desktop from SEA build step ([6298b05](https://github.com/khiops/lasterm/commit/6298b0503f5e5b504bd4a655056a49d7da0894f7))
* **ci:** upload NSIS installer (.exe) not .nsis glob — was uploading only MSI ([7a08146](https://github.com/khiops/lasterm/commit/7a08146f0c60bbf114af26b4602b4d7456289f4f))
* **ci:** use --target for cross-compile — aarch64 agent was built as x86_64 ([9c6a506](https://github.com/khiops/lasterm/commit/9c6a5064cefc265d0a9a4ff14c66e9da5ff11d62))
* **desktop+hub:** desktop reads runtime.json for hub port, no hardcoded fallback ([3bec53f](https://github.com/khiops/lasterm/commit/3bec53f28b64c1fe807e4b1aa9982e5e3aaa3cde))
* **desktop:** absolute URLs for Tauri, sidecar logging, NSIS template marker ([e20b262](https://github.com/khiops/lasterm/commit/e20b2623a4b30b34ef21ea371ecf1d36bfacd4e6))
* **desktop:** add mut to sidecar rx receiver ([6f61818](https://github.com/khiops/lasterm/commit/6f618186381913fe5799d31cde2d51c6a887872b))
* **desktop:** auto-auth flow, titlebar z-index, sidecar paths + test updates ([e7db460](https://github.com/khiops/lasterm/commit/e7db460c1bda1cfa28dd82172f78d02712657dbc))
* **desktop:** disable CSP — blocks Tauri IPC, inline styles, and xterm.js rendering ([8698e98](https://github.com/khiops/lasterm/commit/8698e983e88334b4c2c852431c248bbf37d493da))
* **desktop:** enable DevTools in release + add 127.0.0.1 to CSP for debugging ([0d8f981](https://github.com/khiops/lasterm/commit/0d8f98131501153aeaeead693a2a605f04f753bc))
* **desktop:** floor @tauri-apps/plugin-shell range at the patched 2.2.1 ([7454020](https://github.com/khiops/lasterm/commit/745402028af73c7dfe823c92271bdd9bc78f2cff))
* **desktop:** move license from nsis to bundle level (licenseFile) ([65a22fd](https://github.com/khiops/lasterm/commit/65a22fd4ef2f35263a944c856573c82d274c8c02))
* **desktop:** pass 'start' arg to hub sidecar (was exiting immediately) ([9435bbb](https://github.com/khiops/lasterm/commit/9435bbbdcfbec8732521e1326b2a8bf73de0e99a))
* **desktop:** place sidecars in src-tauri root, not binaries/ subfolder ([24e22e6](https://github.com/khiops/lasterm/commit/24e22e6dcfc4a13dcd0459ebcf2c5fcd80f13eec))
* **desktop:** Tauri command for auto-auth, better pairing error handling ([bbecc1f](https://github.com/khiops/lasterm/commit/bbecc1ff9fb6d953f6c3d9bc4163ddcb258fee75))
* **desktop:** use async spawn for sidecar log receiver ([45fef64](https://github.com/khiops/lasterm/commit/45fef64df8d123ad5fcbd32c7acc7ecf18ad9cb4))
* **hub,agent:** address review conditions — version validation, daemon logging, doc fix ([7293ea2](https://github.com/khiops/lasterm/commit/7293ea28377dc7bd5f8b7b12cbcbaf9bee8e67db))
* **hub,agent:** create socket parent dir before bind so the daemon starts under WSL ([72cf1ed](https://github.com/khiops/lasterm/commit/72cf1eddbb97dd58508aff71eefdd61bc71f7238))
* **hub,shared,agent:** address 5 S-priority review findings (F-004,F-005,F-006,F-007,F-009) ([b344a5f](https://github.com/khiops/lasterm/commit/b344a5f2d54e0fdfd9211cf374f9db8b4b88fdaa))
* **hub,web,shared:** move title resolution from client to hub + UX bugfixes batch 2 ([82f3d22](https://github.com/khiops/lasterm/commit/82f3d22018c6f7808fa6a7792804c58f93d4c578))
* **hub,web:** 3 M-priority bugs — SSH test auth, bell aggregation, delete modal ([a002a84](https://github.com/khiops/lasterm/commit/a002a84615b0ab89848aca8f33f7cf2e095e607f))
* **hub,web:** 3 M-priority bugs — SSH test auth, bell aggregation, delete modal ([553a68c](https://github.com/khiops/lasterm/commit/553a68c5488fc8d2c61e5d6f970df3aa2b764c54))
* **hub,web:** harden host-group input validation and useLogs request races ([960aa2d](https://github.com/khiops/lasterm/commit/960aa2df37125dd988fce13669bf98f6980f14b8))
* **hub,web:** propagate SSH spawn errors to UI + deploy instructions modal ([5d8929f](https://github.com/khiops/lasterm/commit/5d8929f226e825c194c7da8d8bd39d7c83973ee3))
* **hub+agent:** daemon-only local agent + ConPTY stdout leak workaround + 8-digit pairing UI ([106df20](https://github.com/khiops/lasterm/commit/106df20818230eff6c648b6a68440be2962c3ed5))
* **hub+agent:** final LOW fixes — SEC-020/024/027/028 ([123bef3](https://github.com/khiops/lasterm/commit/123bef3e3a71ae3f28b4108a10245424bc0f5d94))
* **hub:** add CORS headers + skip auth on OPTIONS preflight (Tauri cross-origin) ([d34f7d4](https://github.com/khiops/lasterm/commit/d34f7d4f6f1ba2bc86b702224dda801d9eb9affe))
* **hub:** address M5 review findings — TS errors, Windows compat, stale comment ([afc1ab8](https://github.com/khiops/lasterm/commit/afc1ab8ed5849c3d2982f610a6a180f52b029c5d))
* **hub:** always cache passphrase 60s for TOFU retry + trace logging ([f0999d4](https://github.com/khiops/lasterm/commit/f0999d4a94429965cc162be58ab62594524d8dfb))
* **hub:** bundle better-sqlite3 JS in SEA — shim bindings to use dlopen'd addon ([399ffd6](https://github.com/khiops/lasterm/commit/399ffd6ad377727759765d87dbfce7b798c918e1))
* **hub:** correct resolveAgentPath dev-mode traversal (4 levels, not 5) ([485830b](https://github.com/khiops/lasterm/commit/485830bf799568666292de601b38ad6d80bbf9ac))
* **hub:** cross-platform build script — replace cp -r with Node.js fs.cpSync ([ea5f321](https://github.com/khiops/lasterm/commit/ea5f32128d9d54427dff12ce6eadc7aadec2b109))
* **hub:** embed toml-edit WASM as SEA asset — fixes WebAssembly crash in packaged binary ([81393a8](https://github.com/khiops/lasterm/commit/81393a8c133beb8bbe49014b42d4cd33bd6448c6))
* **hub:** integration fixes — restore SEC-008 TOFU flow, add missing type fields, remove dead LogViewer ([1e10bcd](https://github.com/khiops/lasterm/commit/1e10bcd544873f468ef86463b1f232582b51223c))
* **hub:** P0 security fixes from audit + catalog hygiene ([b605745](https://github.com/khiops/lasterm/commit/b605745769ccaddc1471aca34dc8e34e061b09ec))
* **hub:** P1 security fixes + quick wins (SEC-004/005/009/010/019/022/023/029/030) ([e21cd8d](https://github.com/khiops/lasterm/commit/e21cd8d92d64bfc07bda0e9b6dc5fd654e886a8b))
* **hub:** pre-decrypt SSH key with passphrase before connect — fixes ed25519/bcrypt auth ([3104d27](https://github.com/khiops/lasterm/commit/3104d270c9f324e71414b45240592360bd13abce))
* **hub:** put cmd.exe first in Windows shell discovery — pwsh.exe incompatible with winpty ([5c339a1](https://github.com/khiops/lasterm/commit/5c339a15c2df8b6ea219a5b412d55202a0e0525d))
* **hub:** re-serialize decrypted SSH key as PEM — fixes ed25519/bcrypt connect ([5318b00](https://github.com/khiops/lasterm/commit/5318b0051f214a7d81d57d8bc7804b1a92836734))
* **hub:** remaining P1+P2 security fixes (SEC-002/007/008/011-017) ([b29f335](https://github.com/khiops/lasterm/commit/b29f3350816e9f4e16fc2050b538d254f2684810))
* **hub:** remove LocalAgent dead code, fix agent path for Rust binary ([b486717](https://github.com/khiops/lasterm/commit/b4867171a5d19c45d4bca95f306eccf64e672ccd))
* **hub:** remove non-null assertions in session-manager spec ([8be429b](https://github.com/khiops/lasterm/commit/8be429b838c137912e1c79fc39983f0687c4c3a5))
* **hub:** resolve agent binary path in SEA/Tauri mode (use co-located binary, not dev main.js) ([7ada002](https://github.com/khiops/lasterm/commit/7ada002abefabbf4ceb816a9520d0380c7a2c2e0))
* **hub:** resolve review blockers — rate limit, exactOptionalPropertyTypes, lint ([08acdec](https://github.com/khiops/lasterm/commit/08acdec55827c4eabf3308715416e29ddcd4e569))
* **hub:** review findings F-001/002/003/004 — WS auth expiry, protocol types, CORS escape, TOFU comments ([56ce4be](https://github.com/khiops/lasterm/commit/56ce4be9190932ef3cc69e94a2433e84351c01df))
* **hub:** route interactive SSH prompts by owner identity, not bare host ([#43](https://github.com/khiops/lasterm/issues/43)) ([bd2cc04](https://github.com/khiops/lasterm/commit/bd2cc0413d843e377c8bb90843b1b2bb7b5243c4))
* **hub:** runtime.json persists actual port after zero_conf retry ([1e5b518](https://github.com/khiops/lasterm/commit/1e5b518cdc7ffc26dc8341b7bbd506967c3cbf48))
* **hub:** SEA bundle must invoke main() — cli.ts exports but never self-calls ([a30e1ce](https://github.com/khiops/lasterm/commit/a30e1ceccc9e94ba6d2e9e3f5d1cb48bd27504c5))
* **hub:** single-flight local agent daemon connection + level-gated debug logging ([#53](https://github.com/khiops/lasterm/issues/53)) ([d67e3d5](https://github.com/khiops/lasterm/commit/d67e3d54b63ab5223d91b5b061e0d6aa228ac689))
* **hub:** skip probe in connectOrLaunch — direct connect avoids named pipe AUTH race on Windows ([eb987ea](https://github.com/khiops/lasterm/commit/eb987eaa65e33e78a3f93aba57ee651821eeae85))
* **hub:** snapshot timeout 5s (prevents hang) + revert shell order to pwsh-first ([cf63a35](https://github.com/khiops/lasterm/commit/cf63a35565d9636a1dfd80c7775e270b0f75e8c5))
* **hub:** SSH verbose logging + DELETE host cascade + About modal verified ([fb21d6f](https://github.com/khiops/lasterm/commit/fb21d6f89a7801592d710443a1c749715da26664))
* **hub:** unify agent message routing via pendingRequests dispatcher ([21e8738](https://github.com/khiops/lasterm/commit/21e87388d1d6d1d4d132247ad47898ac929d16c7))
* **hub:** use @fastify/cors instead of manual CORS — supports credentials + remote hubs ([3b45543](https://github.com/khiops/lasterm/commit/3b455432658ee0923f1c4d92ec5634d98aa1fe1c))
* **hub:** use max Shell number instead of count to avoid duplicate titles ([a50177c](https://github.com/khiops/lasterm/commit/a50177cd2f606e6870a5c582f65d06850f727e74))
* **hub:** use ssh_user from host config instead of parsing sshHost only ([26771fb](https://github.com/khiops/lasterm/commit/26771fb6d8112d4bc1b28b8035b3b83b6b95fcee))
* **hub:** wait for daemon readiness in SEA mode before success ([#66](https://github.com/khiops/lasterm/issues/66)) ([a6e3960](https://github.com/khiops/lasterm/commit/a6e3960db448e52c2fcd5fad0b35786650996030))
* **hub:** wire up main.ts, fix WS auth bypass, auto-copy migrations ([01f8fec](https://github.com/khiops/lasterm/commit/01f8fece2931ec79864ab9696621da9ed553b329))
* review findings F-001/F-002/F-003 + test isolation for seedShellProfiles ([3ba6639](https://github.com/khiops/lasterm/commit/3ba663967532d274f5d211857b45205170bb1c36))
* **root:** add backpressure flow control to PTY input pipeline ([51feac5](https://github.com/khiops/lasterm/commit/51feac50b803c2811f626137d0a990c86f4da266))
* **root:** clear all S-priority review backlog — 24 items across 8 blocks ([27c675e](https://github.com/khiops/lasterm/commit/27c675e3bdde53cb186a8828524291e35395a66f))
* **root:** exclude spec files from build tsconfigs, add @types/node to all packages ([544c2f0](https://github.com/khiops/lasterm/commit/544c2f0e9cc7cdea4339c60deb6c7765086c6674))
* **root:** host status dot + configurable dead channel tab behavior ([a7e8a0c](https://github.com/khiops/lasterm/commit/a7e8a0cc60d85046835eabf45a8cdd04c77594eb))
* **root:** make orchestrator model-agnostic in Workflow Execution Strategy ([a1f1a0b](https://github.com/khiops/lasterm/commit/a1f1a0bcd49e7f4a9eb6efcbc9a393d512e698c8))
* **root:** prevent agent crash on channel destroy and keep dead tabs ([75484fc](https://github.com/khiops/lasterm/commit/75484fc0383264ff7cdb32358b7b5d9545681141))
* **root:** push-first state architecture and write-lock race fix ([3609073](https://github.com/khiops/lasterm/commit/3609073afe724294a9c0186990f2f9eea506cf22))
* **root:** resolve seq collision, font reload, and UI polish for warm restart ([39db256](https://github.com/khiops/lasterm/commit/39db256c7b1207ea01740e3b0e09a34daae81c82))
* **root:** restore write-lock state after WS reconnection ([e11e438](https://github.com/khiops/lasterm/commit/e11e438bca015ef386c561546c3d0aeedeca9a36))
* **root:** review fixes — whitespace-only title validation, dead code removal, eslint comment ([3797bd6](https://github.com/khiops/lasterm/commit/3797bd65f352fffaead12151b6d6dadf1e7a7338))
* **root:** review fixes — WS input validation, GC config, SendQueue DRY, composable tests ([ca66b69](https://github.com/khiops/lasterm/commit/ca66b69ef7f6dcc6d61d70adac593425307ee908))
* **root:** Sonnet for code implementation, Opus for review — best cost/quality ratio ([883bfa0](https://github.com/khiops/lasterm/commit/883bfa02372305ffe2a01d2e45fad53257bf4870))
* **root:** upgrade vite 6→8 and pin vulnerable transitives ([#73](https://github.com/khiops/lasterm/issues/73)) ([91b4454](https://github.com/khiops/lasterm/commit/91b44543860c13c94f4711eecc9b92bb8aa862d6))
* **root:** wire per-package test scripts to root vitest projects ([#70](https://github.com/khiops/lasterm/issues/70)) ([8d30343](https://github.com/khiops/lasterm/commit/8d30343f733daa436dedc72432e5cc9fe1ddc786))
* **scripts:** look for node-pty prebuilds in SEA packaging ([6e1662d](https://github.com/khiops/lasterm/commit/6e1662de1eb6e2edf9845dd8db9d0193fd2cf5e1))
* **scripts:** use shell on Windows for npx/postject in SEA build ([55eedae](https://github.com/khiops/lasterm/commit/55eedae06e21a9036e41880b0c2cff1f1ea903fa))
* **shared:** exclude sea-addon-loader from barrel export (breaks Vite web build) ([ccc696b](https://github.com/khiops/lasterm/commit/ccc696b7b876fbbe4f5f23192d61d32db0f72ad2))
* **tests:** cross-platform test suite — Windows named pipes, dead LocalAgent cleanup ([a1f31cd](https://github.com/khiops/lasterm/commit/a1f31cdffb7af4d910e1bf00b20365e465f1e401))
* **tests:** fix 3 remaining Windows test failures (shell-seed, config API) ([e9d9038](https://github.com/khiops/lasterm/commit/e9d90382b1dd6b72402e9233aad59f721e781f67))
* **tests:** make test suite cross-platform for Windows ([32494a2](https://github.com/khiops/lasterm/commit/32494a2933147ca00c011be61e425b76df3c49fb))
* **web,hub,agent:** resolve 16 L-priority tech debt items ([0df8622](https://github.com/khiops/lasterm/commit/0df8622d470695faf8d43a4e3032646420f9d97b))
* **web,hub,agent:** resolve 16 L-priority tech debt items ([bc2807b](https://github.com/khiops/lasterm/commit/bc2807b63cf4af67c4b676bfe368cfcafd3c151a))
* **web,hub:** multi-client channel sync + SSH reconnect for encrypted keys ([930a299](https://github.com/khiops/lasterm/commit/930a299ce5f2fc906594e1c91e4354a531f8507e))
* **web,hub:** resolve 10 UX bugs across channel lifecycle, pairing, and theming ([b037c40](https://github.com/khiops/lasterm/commit/b037c403828fdd6d13405d1fc295ea2b89d431eb))
* **web,hub:** resolve 9 M-priority Sprint 1 review findings ([#4](https://github.com/khiops/lasterm/issues/4)) ([7a4a862](https://github.com/khiops/lasterm/commit/7a4a862e8c109028ded43cbe18cbaa57d898b2c8))
* **web,hub:** SSH key picker — fix relative URL fetch + filter .pub/config files ([1497184](https://github.com/khiops/lasterm/commit/1497184759a380edc708cd3fc64e38726a8a1044))
* **web,hub:** UX bugfixes batch 2 + tab identity refactor ([b14604e](https://github.com/khiops/lasterm/commit/b14604ef8225400ab86bb842ea59f49fa3865083))
* **web,hub:** UX-05 review blockers — wire sound/notifications, badge clear, reconnect, timers ([ced5e3e](https://github.com/khiops/lasterm/commit/ced5e3ea673b70b8abe867266795ef13867a5fc5))
* **web:** bell badge persists ~1s on active tab, scroll no longer clears bells ([1f55b40](https://github.com/khiops/lasterm/commit/1f55b40c7286a4bd4ac6fe072f806ed7957d8662))
* **web:** clear bell + activity in store on tab focus ([b945007](https://github.com/khiops/lasterm/commit/b945007ad187af34e64365ae47c12cd2d8b352b0))
* **web:** close tab when channel is explicitly deleted from sidebar ([0988ddb](https://github.com/khiops/lasterm/commit/0988ddb07faa8ad44cb31b41acf0c141c8f61479))
* **web:** enable Ctrl+V paste and Ctrl+C copy in terminal ([97cde1c](https://github.com/khiops/lasterm/commit/97cde1c4d2ef6eb6f04fde2e20805b8a56ccf425))
* **web:** enable host/channel settings overrides and wire bellStyle to xterm.js ([b9ccf3b](https://github.com/khiops/lasterm/commit/b9ccf3b6ab2744bea58dcf2ec6e8fd762debff24))
* **web:** filter ERROR listener by channelId in reattachChannel (race condition) ([8dd2b34](https://github.com/khiops/lasterm/commit/8dd2b34524ce3be10827f02690281e8f81f74bcc))
* **web:** hide "Move to General" for channels already in General group ([20ca7f1](https://github.com/khiops/lasterm/commit/20ca7f1d3db7ba4a5316322a01d1b12307930baf))
* **web:** hide write-lock indicator on dead channels ([6366684](https://github.com/khiops/lasterm/commit/6366684639f03a686fb59cd8808eda1aa41d1354))
* **web:** keep terminals alive across tab switches (v-show instead of destroy/recreate) ([567eac7](https://github.com/khiops/lasterm/commit/567eac71be92d8f2b5ab7ece9f0df84ec0cd703f))
* **web:** move AppearancePanel before v-if/v-else chain in App.vue ([4eaceb2](https://github.com/khiops/lasterm/commit/4eaceb26fa1fbcc374621ac9db3da8daee5447c4))
* **web:** only clear channels on host switch, not on refresh — keeps tabs open ([dae8149](https://github.com/khiops/lasterm/commit/dae81493cf288b5d97bdf30b18ccd60507d65975))
* **web:** pass hostId prop to TerminalPane for per-pane visual profile ([04ed02e](https://github.com/khiops/lasterm/commit/04ed02e6740410a06c8cf68af779eb15baa7cffb))
* **web:** prevent auto-spawn on SSH hosts (avoids Starting… timeout tab) ([b013a6c](https://github.com/khiops/lasterm/commit/b013a6c0f8546c8ea1af650765508c737d0f98fd))
* **web:** resolve font URLs against hub base URL for Tauri ([234764f](https://github.com/khiops/lasterm/commit/234764fd3be380a6bedea56fd456115a6c2e3058))
* **web:** resolve font watcher race and finalize channel names story ([d2f7905](https://github.com/khiops/lasterm/commit/d2f79057beced3a03be0dd6547be4568e0c30a2b))
* **web:** resolve typecheck errors from UX-03 host entity changes ([57dda20](https://github.com/khiops/lasterm/commit/57dda20bce44e52c63aebbbe34a6ed805b9b6429))
* **web:** settings theming (light/dark), tab activation, font auth/list + index.html no-cache ([#54](https://github.com/khiops/lasterm/issues/54)) ([5792eab](https://github.com/khiops/lasterm/commit/5792eabcdd0d58152d69e991a07da1151b29821b))
* **web:** show bell badge on channel sidebar and tab bar for active tab ([e74cc37](https://github.com/khiops/lasterm/commit/e74cc373b472348e083a046ee324e8319dce9e9e))
* **web:** sidebar click always opens tab even when re-selecting same channel ([d5d81eb](https://github.com/khiops/lasterm/commit/d5d81ebd0697c3765998d9141acd80b8e398c9c0))
* **web:** snake_case mapping + edit host remount ([46a21d4](https://github.com/khiops/lasterm/commit/46a21d4d6ffc018a8250c11fb9df164d135dc6fd))
* **web:** split pane creates vacant instead of terminal, enforce max 4 panes ([3dff4f9](https://github.com/khiops/lasterm/commit/3dff4f9d92c85241fedffeee20c8cf3f9f25347a))
* **web:** TypeScript strict mode errors (vue-tsc CI) ([9c96659](https://github.com/khiops/lasterm/commit/9c966599d041da89fc3f2b5e8c8a6eaf214676fb))
* **web:** unread line bar + host DnD — 3 bugs found during E2E ([3a95d32](https://github.com/khiops/lasterm/commit/3a95d32f13a9afe69dac0e769afd2d622342843b))
* **web:** write-lock dialog shows channel title instead of raw ID ([9bf223d](https://github.com/khiops/lasterm/commit/9bf223d16795366e52c0e77e0d2e633eeec86c83))
* **web:** write-lock takeover now visible on observer clients ([81c2c0a](https://github.com/khiops/lasterm/commit/81c2c0adf8bbc39babdd6153d26cd8ace8b6358e))


### Refactoring

* audit P2 batch — route splitting, WS handlers, pagination, cleanup (AUD-017/018/019/020/021/023/024/025) ([38f76d7](https://github.com/khiops/lasterm/commit/38f76d7f06c953aeded8bb90c175baaeaca6ce65))
* **hub,web:** AUD-024 — verb-in-URL cleanup for reorder/purge endpoints ([db52d64](https://github.com/khiops/lasterm/commit/db52d64ef39d64d3780fc85397984c8d117e8f44))
* **hub,web:** consolidate /api/config/resolved into /api/config/cascade ([e65e3fa](https://github.com/khiops/lasterm/commit/e65e3faaa60cdb4794d4e78b580591410997fa10))
* **hub,web:** remove dead host-group DAL methods + define theme-aware --nt-* tokens ([29aac9e](https://github.com/khiops/lasterm/commit/29aac9e12f78bb1ae4910c8d17fd99cb5f51ac99))
* **hub:** AUD-014/015 — decompose SessionManager + split MetaDAL into domain DALs ([9460208](https://github.com/khiops/lasterm/commit/94602081f534f86aa04d1a70904e519d83dd0e6a))
* **hub:** extract _storeSnapshot helper (DRY fix F-003) ([2129051](https://github.com/khiops/lasterm/commit/2129051683ec2e4cfd06a20bfa1a14d570d6f65c))
* **hub:** extract sanitizeFilename to shared upload-utils ([86598d3](https://github.com/khiops/lasterm/commit/86598d3153f9460eef2d907c1bc836602f1f72ac))
* **root:** rename project nexterm → termora ([339b198](https://github.com/khiops/lasterm/commit/339b1984aab732cf9eeca8711ed35da617661bed))
* **root:** simplify default channel title to 'Terminal' instead of 'Shell #N' ([7a842cb](https://github.com/khiops/lasterm/commit/7a842cb49fa15ca24f149d9023aa5d292c6b38d3))
* **web:** AUD-016 — split useLayout (793 lines) into useTabManager + usePaneTree ([b70f09a](https://github.com/khiops/lasterm/commit/b70f09aa4f21fc6dbc4c1cc1cb6bc6a300e9481d))
* **web:** decouple tab identity from channelId, add pane focus tracking ([233c0f5](https://github.com/khiops/lasterm/commit/233c0f50aafb576a18884bae0f14fcf9437f9476))
* **web:** per-terminal profile resolution via cascade API ([f5ae339](https://github.com/khiops/lasterm/commit/f5ae339ef528b5e9522f806320d6e545d70bd652))
* **web:** rename useFontDrop → useFileDrop with configurable extensions ([99b3bf1](https://github.com/khiops/lasterm/commit/99b3bf120b59359dfaaca4b79765065aeb6c7c11))


### Performance

* **hub:** stream log-search reads instead of slurping whole file ([80f8db3](https://github.com/khiops/lasterm/commit/80f8db39038ee362fc3d2e037017858163594e08))


### Tests

* **agent:** skip LOG frames before SPAWN_OK in full lifecycle test ([1fe598f](https://github.com/khiops/lasterm/commit/1fe598f429839c45239104b6313c0920fea6240c))
* **async-xpty:** drain PTY output until EOF to fix flaky env/output tests ([707a67c](https://github.com/khiops/lasterm/commit/707a67cb732c0042cc2bd556455e4aba79c9d7ac))
* **e2e:** add regression scenarios 89-92 for bell, scroll, SSH spawn, group dialogs ([1be5f86](https://github.com/khiops/lasterm/commit/1be5f86ec352a14de205411b18543bb863b6aba2))
* **hub,web:** cover host-groups API routes and useLogs composable ([2c45abb](https://github.com/khiops/lasterm/commit/2c45abb7bfaa5cb5bf283591763f09e912b81962))
* **hub:** harden ssh-keys.spec.ts isolation (mkdtempSync + afterEach cleanup) ([4aa1dba](https://github.com/khiops/lasterm/commit/4aa1dbabb79a49b14a33e5876621e31a059af91b))


### Documentation

* add build matrix spec, plan, and fix JSON formatting ([171b70f](https://github.com/khiops/lasterm/commit/171b70f556733886fca27f492d305b67c26c84e1))
* add E2E scenarios for UX-03, UX-05, UX-07 (scenarios 59-88) ([3e9c1e8](https://github.com/khiops/lasterm/commit/3e9c1e8b9562de146a6d857a29fe560d337fdd26))
* agent as universal PTY manager, port 4100, XDG/Windows paths ([4541965](https://github.com/khiops/lasterm/commit/454196558d4a271bbec917590d26067fa26c9e00))
* **audit:** update report v1.1 — mark 4 P0 findings resolved ([456d910](https://github.com/khiops/lasterm/commit/456d910c6d5fe5720945a90f5e176147cd2fb61b))
* **audit:** v1.2 — 13/30 findings resolved (P0 all done, P1 4/6, quick wins 7/7) ([dd08540](https://github.com/khiops/lasterm/commit/dd085408790507a59038a6aeb3389b34993be590))
* **audit:** v1.3 — 23/30 findings resolved (P0+P1 all done, P2 9/9) ([71ef032](https://github.com/khiops/lasterm/commit/71ef0321d23ba57ae4348611c6be99721541650d))
* **audit:** v1.4 — 24/30 resolved, all P0/P1/P2 done, SEC-018 structured logging ([6124b18](https://github.com/khiops/lasterm/commit/6124b18f09307e9c9675c305807319c888074f92))
* **audit:** v1.5 — 30/30 findings closed, overall health 🟢 SECURE ([1b8d9ad](https://github.com/khiops/lasterm/commit/1b8d9ad3474d165ebbab4fb19547ec950c9515fd))
* **briefs:** UX ideation — 8 stories with coherence addendum ([388b438](https://github.com/khiops/lasterm/commit/388b4380ac96b874cf5dfd9e468021e3d7b13522))
* complete MVP specification suite — IDEATION_BRIEF, SPEC, PROTOCOL, STORAGE, SECURITY, MVP_ROADMAP, TODO ([709cecf](https://github.com/khiops/lasterm/commit/709cecf2d49f00dd4de1eb56bffaeda13ea721a9))
* document local production SEA build & run (verified on Linux) ([9d734f3](https://github.com/khiops/lasterm/commit/9d734f32ce1aab20b8410c81329394451ca3ef3a))
* finalize UX-03 — decisions archived, TODO cleaned, spec canonical ([684231a](https://github.com/khiops/lasterm/commit/684231abbc32a6f2597603a6e3661e7b5a4697b7))
* finalize UX-05 — decisions archived, TODO cleaned, spec canonical ([e888c1e](https://github.com/khiops/lasterm/commit/e888c1e3808182e669109e7816dea219027693e6))
* finalize UX-07 ([e6bc691](https://github.com/khiops/lasterm/commit/e6bc6917b422472169baca61c4013922a0e95901))
* first codebase audit — OVERVIEW + BACKLOG (25 items, 4 P0) ([6f6bdfe](https://github.com/khiops/lasterm/commit/6f6bdfef6e8496901afd0ed688be3891d15349c0))
* font picker spec and implementation plan ([58e9fb6](https://github.com/khiops/lasterm/commit/58e9fb6c1814199c295630b024c5bdc644237448))
* mark all audit P0+P1 items as completed ([60dce5f](https://github.com/khiops/lasterm/commit/60dce5fd6142bd73b9afdf15c654c3449d466088))
* mark all audit P2+P3 items as completed ([1c4fb0a](https://github.com/khiops/lasterm/commit/1c4fb0ae751fea5ce1b471e4672a8dad0c1d9cef))
* mark desktop-translucency spec canonical ([97d1e11](https://github.com/khiops/lasterm/commit/97d1e11435d738769c82a964c3d20a5d44a566d4))
* **plans:** mark [#43](https://github.com/khiops/lasterm/issues/43) redesign specs + rust-agent canonical ([cf67536](https://github.com/khiops/lasterm/commit/cf6753680d689c503c4086d4f151ad978dde0c2e))
* **plans:** promote UX-01, UX-02, UX-04, UX-06 to canonical ([a64603e](https://github.com/khiops/lasterm/commit/a64603eb310ef738bfed7a2026016793b3e40098))
* **plans:** Sprint 1 specs — UX-06, UX-01, UX-02, UX-04 (hardened) ([2a2a0a0](https://github.com/khiops/lasterm/commit/2a2a0a092f5aa0f7ab68b6b3b5cf32676a02e432))
* record automated release chaining design decisions ([585f593](https://github.com/khiops/lasterm/commit/585f5930372a1dd41967b68fb03533e26d62db07))
* record release-please version-sync design decisions ([#64](https://github.com/khiops/lasterm/issues/64)) ([8a53da1](https://github.com/khiops/lasterm/commit/8a53da12bf741bbbf8c35df8e2434fcf4ee2fa6e))
* restructure to @nexterm/* org + clients/web/ + clarify naming ([f3518af](https://github.com/khiops/lasterm/commit/f3518afdfe9f97a3a06b69546bc48104a7d9888b))
* **root:** add channel names review findings to backlog ([288254a](https://github.com/khiops/lasterm/commit/288254abd87b54623064071eee2d6d8bde0a50d6))
* **root:** add E2E testing checklist for channel/tab lifecycle ([a30bc6a](https://github.com/khiops/lasterm/commit/a30bc6a1dab6457cea42ae815ed8be45a81c9c94))
* **root:** add review findings to backlog ([7971437](https://github.com/khiops/lasterm/commit/797143712f72fd91b94a606be05a80f7a7398eaa))
* **root:** add Workflow Execution Strategy with mandatory model routing ([4753609](https://github.com/khiops/lasterm/commit/475360957c4e0ed10ada7f5e76d59615b73b37dc))
* **root:** complete E2E run [#1](https://github.com/khiops/lasterm/issues/1) — 16/18 pass, 2 manual-only skipped ([8d37027](https://github.com/khiops/lasterm/commit/8d37027f9dc562c6364ba3420b72a51b3119a2b8))
* **root:** config reference + backlog cleanup ([387f9f0](https://github.com/khiops/lasterm/commit/387f9f028a19c9989207d7030580d36a1c542fb0))
* **root:** E2E run [#1](https://github.com/khiops/lasterm/issues/1) — 17/18 pass, add multi-browser write-lock test ([cd0a4c9](https://github.com/khiops/lasterm/commit/cd0a4c94e7b9d2531e847cd179209070fbba9f01))
* **root:** M2 complete — update TODO and CLAUDE.md ([9a614f3](https://github.com/khiops/lasterm/commit/9a614f3718b8607299268f2d75247f177035107f))
* **root:** mark 3 M-priority bugs as resolved in TODO.md ([ce1af4f](https://github.com/khiops/lasterm/commit/ce1af4f9b4fc22bc4e156db7320228f4bcfde546))
* **root:** restructure E2E test suite and fix COHERENCE brief schema ([35442b8](https://github.com/khiops/lasterm/commit/35442b8cbb6b78cb7d5ad67c642f97a427e810cc))
* **root:** restructure TODO by priority tiers + packaging strategy ([afa0be6](https://github.com/khiops/lasterm/commit/afa0be6ffbe8d99adbf30ffe38e8a0967804ebf2))
* **root:** update architecture docs for agent daemon transport ([7bf51c3](https://github.com/khiops/lasterm/commit/7bf51c34701971534c1c28edaefa85748c1cbbdf))
* **root:** update E2E run log and dev scripts for daemon lifecycle ([629f6aa](https://github.com/khiops/lasterm/commit/629f6aa885123ead84f0d7d43da269b8c6443677))
* SSH key picker spec and implementation plan ([e0d8d44](https://github.com/khiops/lasterm/commit/e0d8d446dba6e2bfbc8bb7ee14aa845af46928b3))
* sync all audit items (P0-P3) into TODO.md for next session ([bd75bdb](https://github.com/khiops/lasterm/commit/bd75bdb403bbd7e1f554ab2e2459eb0d3db39941))
* sync audit findings (P0+P1) into TODO.md ([3535de9](https://github.com/khiops/lasterm/commit/3535de9107ac815f0ea20ad6ffbafb4ce8a93fc7))
* update TODO.md — 16 completed items, 2 new discovered items ([53936a5](https://github.com/khiops/lasterm/commit/53936a57ebaa80e78588358ca3c53207699505b7))
* **web:** UX-11 Connection Experience spec — adversarial + 3-LLM hardened ([08ae2f8](https://github.com/khiops/lasterm/commit/08ae2f88d0621452aa14e02e345cb49cec495db7))


### CI/CD

* --ignore-scripts for Web UI build (no native addons needed) ([811eea5](https://github.com/khiops/lasterm/commit/811eea5ab73d2e319478fd714dada862dd76bfbe))
* add --clobber to release upload — handle partial reruns ([190d858](https://github.com/khiops/lasterm/commit/190d858b47d79d176237897f1552d221fe22ba22))
* add desktop Cargo.toml to Release Please + dynamic version patching ([f63036b](https://github.com/khiops/lasterm/commit/f63036bc4168a90ce602376f70e572cf178ccdf4))
* add desktop/NSIS build to release pipeline — download from release, upload installers ([9754bdd](https://github.com/khiops/lasterm/commit/9754bddff8e756e4cf7b8fb75c5fa7330a3ee9c0))
* add ilammy/msvc-dev-cmd to setup MSVC env (link.exe in PATH) ([f148714](https://github.com/khiops/lasterm/commit/f1487148a06f48162761af181360447f802b4a58))
* add publish-release verification — fail if still draft after edit ([4a72ead](https://github.com/khiops/lasterm/commit/4a72ead8b8cb75ddea062b1a4aee389d61f8cbe2))
* add sccache for faster Rust builds in Tauri CI ([443155f](https://github.com/khiops/lasterm/commit/443155f04d526e715b28e072fa80d231293248e7))
* add smoke test job to diagnose org startup_failure ([6620854](https://github.com/khiops/lasterm/commit/662085417b6021820ac11306aa13b86368024bc0))
* add workflow_dispatch to release pipeline + reuse existing releases ([835b46c](https://github.com/khiops/lasterm/commit/835b46c9a7b674bdce79935f6176d8ac6eac598b))
* add workflow_dispatch trigger for manual reruns ([1a508b1](https://github.com/khiops/lasterm/commit/1a508b1f5a16ebe25486233c81b4207ee2ec0b6e))
* align tauri.conf.json version with release tag at build time ([e35d01b](https://github.com/khiops/lasterm/commit/e35d01bd0448ce6cce821e45a54bd9517e413665))
* all hosted runners (ubuntu-latest + windows-latest) — self-hosted not accessible ([b8e148f](https://github.com/khiops/lasterm/commit/b8e148fecb537b61d68fbe7c1291f2250c41b570))
* all jobs on Windows self-hosted runner (no Linux runner available) ([0b3459e](https://github.com/khiops/lasterm/commit/0b3459e9da3909699a5258792eedad6cc127ef56))
* artifacts + hub/desktop builds only on release tags — zero quota usage on push/PR ([1a3b120](https://github.com/khiops/lasterm/commit/1a3b120149603dee2e9e934114011e9ac8dc37ff))
* auto-cleanup old caches after CI — keep 1 per group ([50390e2](https://github.com/khiops/lasterm/commit/50390e2166e61e74cd990a54ee2b0371eb61628a))
* delete ALL draft releases for tag before creating — fix duplicate drafts ([f018d53](https://github.com/khiops/lasterm/commit/f018d53779c3d0b4f41ae83ab3ba173cdce634ec))
* delete stale draft releases before recreating — handle retag reruns ([922a9ff](https://github.com/khiops/lasterm/commit/922a9ffc177c1a00673c1619b725eba9a9b47f90))
* disable macOS builds temporarily to save runner minutes ([9cc3614](https://github.com/khiops/lasterm/commit/9cc3614ce6e36b5862989ae0486315b478fb5d5a))
* drop darwin-x64 target (macos-13 runners unavailable) ([fb20cd0](https://github.com/khiops/lasterm/commit/fb20cd012f442674621ce2c417e858582c1d2e51))
* fix release asset naming (triple suffix) + Windows temp path ([2950f50](https://github.com/khiops/lasterm/commit/2950f504fbe7ca21f5f414f87b10f7bc0cf702f2))
* fix Tauri build — patch beforeBuildCommand + shell:bash for Windows runner ([f4bb240](https://github.com/khiops/lasterm/commit/f4bb240284f2cf627371a1719108affbd2c08ff0))
* fix Windows tar path in hub release download ([547c1bf](https://github.com/khiops/lasterm/commit/547c1bf9bc8d9df30e887ecb3109d3f700194e4d))
* install python3/make/g++ for native addon compilation on Linux runner ([9b50700](https://github.com/khiops/lasterm/commit/9b50700e9e80d265528c5dbd986d6c54a2962484))
* Linux hosted (free for public) + Windows self-hosted — zero quota usage ([783a1f0](https://github.com/khiops/lasterm/commit/783a1f049a17c3fe1dfa3c7f6dc572e3b7c814f2))
* Linux self-hosted + Windows hosted — optimize quota usage ([fd02638](https://github.com/khiops/lasterm/commit/fd02638b155cbefe2667388097601bc31f534ab9))
* make sccache graceful — fallback to direct compile if cache unavailable ([40e4bb0](https://github.com/khiops/lasterm/commit/40e4bb0bdbfdd5c7ed5bc371783dca64c28b4243))
* PowerShell checkout on Windows to bypass Avast/Cygwin fork crash ([f4a839b](https://github.com/khiops/lasterm/commit/f4a839bb15c1317eb63f2822fa8bf28b242f433d))
* PowerShell Rust install + defaults shell pwsh for Tauri (no bash in container) ([c3872ba](https://github.com/khiops/lasterm/commit/c3872baf46550f6f44e9883c19d636e32c34cc1b))
* PowerShell Rust install + defaults shell pwsh for Tauri (WSL bash conflicts) ([2c25f8f](https://github.com/khiops/lasterm/commit/2c25f8f31a5686901ff376ad4cac0a663b441055))
* re-trigger release-please after repo permissions fix ([8ead678](https://github.com/khiops/lasterm/commit/8ead678ab243e3a6f4272d47a0834a63e9695199))
* release pipeline uses GitHub Releases directly — zero artifact quota ([0b2d5fa](https://github.com/khiops/lasterm/commit/0b2d5fa9f4d9b149f65610a45cd2c328de4a198a))
* **release:** auto-trigger multi-OS build on release-please merge ([#69](https://github.com/khiops/lasterm/issues/69)) ([af830c4](https://github.com/khiops/lasterm/commit/af830c4b6e3694b3a578d07000cb4ef491650758))
* **release:** fix release-please version sync across all packages ([#68](https://github.com/khiops/lasterm/issues/68)) ([3533d44](https://github.com/khiops/lasterm/commit/3533d44ee32fd02fef9e25334e0d93e48f7727fc))
* remove sccache (redundant with Swatinem), add thin LTO + strip for faster builds ([cee26fc](https://github.com/khiops/lasterm/commit/cee26fc204b5f1c9dc07d8710fdaac7e2cee758d))
* remove thin LTO (slower than default), keep strip only ([f0c486d](https://github.com/khiops/lasterm/commit/f0c486d993d78dfe1d282eb1623c5ed25036b106))
* replace self-hosted Windows runner with windows-latest ([efd16d6](https://github.com/khiops/lasterm/commit/efd16d6e32c6e85ccd9267c56b0c58f18c8987e6))
* restore Linux + Windows self-hosted runners ([07bec34](https://github.com/khiops/lasterm/commit/07bec34ab1e57f392b74a16cb1ad3fdae044683d))
* retrigger ([5f5963f](https://github.com/khiops/lasterm/commit/5f5963f883c473296fe9b3b577adf81f76e509ee))
* retrigger build after Web UI failures ([d749060](https://github.com/khiops/lasterm/commit/d749060c750a23465cd87d1713071d8576af68ec))
* revert sccache (GHA cache backend unreliable), keep Swatinem/rust-cache ([02b77da](https://github.com/khiops/lasterm/commit/02b77daf270d71ab6872b863752d09b47423fc9c))
* revert to dtolnay/rust-toolchain (Windows container now has bash) ([e99716a](https://github.com/khiops/lasterm/commit/e99716ad04b33ec0a0258eaec92e74d5c897de38))
* revert to ubuntu-latest (GitHub Actions global outage, not runner-specific) ([78edd3a](https://github.com/khiops/lasterm/commit/78edd3a04767d8966e84b391f09a1c2c12896032))
* revert workarounds — back to standard checkout + rust-toolchain actions ([b0cdf0e](https://github.com/khiops/lasterm/commit/b0cdf0e4f016f2b21f24fc6ddcda5b4c02ff3d44))
* **root:** add biome lint enforcement, clean up test suppressions ([#71](https://github.com/khiops/lasterm/issues/71)) ([ef6a523](https://github.com/khiops/lasterm/commit/ef6a5238dc8faecaa0a66050dd44b270a27f0ea0))
* run the vitest suite on every PR and push ([5f62a9e](https://github.com/khiops/lasterm/commit/5f62a9ee1b583c751805ee0c7f8e7fa6bce19f44))
* sccache with runtime health check — graceful fallback if cache backend down ([a67b77e](https://github.com/khiops/lasterm/commit/a67b77ec0708f2f20dfd2ede58b7ccf4c16efbe7))
* setup Release Please — auto changelog + version bump on merge to main ([6d79977](https://github.com/khiops/lasterm/commit/6d79977dbdbaf4ef98b43e379220d4d1797f3f98))
* skip cargo test on aarch64 cross-compile (PTY tests need native runner) ([73d6eab](https://github.com/khiops/lasterm/commit/73d6eabf1ca7a601ef1f05fff204910305278a7e))
* split release-sea.yml into reusable build + ci + release workflows ([d3cc927](https://github.com/khiops/lasterm/commit/d3cc92790cde7ad66f4e58537ece60326f715a3f))
* switch to self-hosted runners (Linux WSL + Windows) — zero quota usage ([ec3b8df](https://github.com/khiops/lasterm/commit/ec3b8df7116c27f0e57e3cc3e6ac32f8fd9ee4aa))
* temp use windows runner for Web UI build (ubuntu runners down) ([b4c0fda](https://github.com/khiops/lasterm/commit/b4c0fda66c557e9bbd02d9561aa7f61c1e22c29d))
* update GHA to Node 24 compatible versions (checkout v6, setup-node v6, artifacts v7, pnpm v5, github-script v8) ([f279f18](https://github.com/khiops/lasterm/commit/f279f18a2b6bf8ef8c206fb63622630235cf2e71))
* use jq for tauri version patching (simpler) ([ede3712](https://github.com/khiops/lasterm/commit/ede3712b57cff5e54734264be8714c8d2a435643))
* use ubuntu-22.04 for Web UI build (ubuntu-latest runners failing) ([ccf1e96](https://github.com/khiops/lasterm/commit/ccf1e962282e9115889a736fc44d6d8d63c64864))
* use windows-latest for Web UI build (ubuntu runners unreliable) ([488c635](https://github.com/khiops/lasterm/commit/488c6358127ba4f9a41b3a5dd327005a9345ae21))

## [0.3.2](https://github.com/khiops/lasterm/compare/v0.3.1...v0.3.2) (2026-06-06)


### Bug Fixes

* **hub,web:** harden host-group input validation and useLogs request races ([960aa2d](https://github.com/khiops/lasterm/commit/960aa2df37125dd988fce13669bf98f6980f14b8))

## [0.3.1](https://github.com/khiops/lasterm/compare/v0.3.0...v0.3.1) (2026-06-05)


### Bug Fixes

* **agent:** emit SPAWN_OK before starting the PTY reader task ([ee95f84](https://github.com/khiops/lasterm/commit/ee95f84597956c884197a29c93c71087abe8bd86))
* **hub,agent:** create socket parent dir before bind so the daemon starts under WSL ([72cf1ed](https://github.com/khiops/lasterm/commit/72cf1eddbb97dd58508aff71eefdd61bc71f7238))

## [0.3.0](https://github.com/khiops/lasterm/compare/v0.2.9...v0.3.0) (2026-06-05)


### Features

* **hub:** per-host launch profiles from remote agent HELLO shells + SSH fallback ([c34f3c6](https://github.com/khiops/lasterm/commit/c34f3c620ad03d8aa8d751a1f96a266616168734))


### Bug Fixes

* **ci:** use --target for cross-compile — aarch64 agent was built as x86_64 ([9c6a506](https://github.com/khiops/lasterm/commit/9c6a5064cefc265d0a9a4ff14c66e9da5ff11d62))
* **web,hub:** multi-client channel sync + SSH reconnect for encrypted keys ([930a299](https://github.com/khiops/lasterm/commit/930a299ce5f2fc906594e1c91e4354a531f8507e))
* **web:** write-lock takeover now visible on observer clients ([81c2c0a](https://github.com/khiops/lasterm/commit/81c2c0adf8bbc39babdd6153d26cd8ace8b6358e))


### Performance Improvements

* **hub:** stream log-search reads instead of slurping whole file ([80f8db3](https://github.com/khiops/lasterm/commit/80f8db39038ee362fc3d2e037017858163594e08))

## [0.2.0](https://github.com/khiops/lasterm/compare/v0.1.0...v0.2.0) (2026-04-03)


### Features

* **all:** build versioning — /api/health version field + About modal ([c49eb3b](https://github.com/khiops/lasterm/commit/c49eb3b0e8f746656aedddddfd0d31b5a597130e))
