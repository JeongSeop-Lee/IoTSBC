# IoTSBC 개발환경과 장치별 복구 안내

2026년 12월 17일 개정 · 시제품 인수인계서 제5·6절과 부록을 함께 사용한다. 버전과 컴파일 수치는 2026년 12월 14일 환경 기록이다. 기기 교체 전에 장치별 파일을 확보하고 설치 위치와 버전을 기록한다.

| 대상 | 환경과 설치 자료 | 인계할 원본과 파일 위치 |
| --- | --- | --- |
| 상단 Raspberry Pi 5 | [Python 3.13.5와 설치 명령](raspberry-pi/requirements.txt) · [서비스 복원 예시](raspberry-pi/capstone.service) | `/home/iot/Downloads/`의 `main.py`, `motion_safety.py`, `motion_config.json`, `state.json` 및 `/etc/systemd/system/capstone.service` |
| 하단 Nano ESP32 | [MicroPython 1.29.0](lower-nano-esp32/requirements.txt) | 보드 루트의 `boot.py`, `main.py`, `motion_safety.py`, `motion_config.json`. 저장소에서 가져올 때 **`lower_body.py`를 `main.py`로 저장** |
| 리모컨 Nano ESP32 | [Arduino IDE와 라이브러리](remote-nano-esp32/requirements.txt) | 개발 PC의 `remote_control_v4/remote_control_v4.ino`, 보드 설정과 업로드 기록 |
| 모바일 앱 | [Node.js·Expo와 빌드 명령](mobile-app/requirements.txt) | `IoTSBCApp/` 소스와 잠금 파일, 패치. 납품용 설치본은 앱 담당자가 별도 전달 |

**자료 구분** · 저장소의 설정은 예시다. 실기기의 `state.json`, 하단 `boot.py`, 기기별 실측 설정과 서비스 원본은 장치에서 받아야 한다. 동봉한 `capstone.service`는 기존 인계 기록을 바탕으로 재구성했다. 실기기에서 확보한 파일을 우선한다. 앱 소스의 `1.0.0`은 `app.json`에 적힌 값이며 납품 설치본의 버전은 별도로 확인한다.

## 1. 교체 전 백업

1. 움직임을 모두 멈추고 위치와 설치값을 기록한다. 백업 폴더는 설치 장소와 장치 식별자, 날짜로 구분하고 상단과 하단을 서로 다른 하위 폴더에 둔다.
2. 상단 터미널에서 다음 명령으로 설정을 확인하고 서비스를 중지한다. 중지 중에는 앱과 리모컨을 사용할 수 없다.

```sh
systemctl cat capstone.service
sudo systemctl stop capstone.service
systemctl is-active capstone.service
```

3. `inactive`를 확인한 뒤 위 표의 상단 파일을 PC로 복사한다. `systemctl cat`에 별도 재정의 파일이 표시되면 함께 보관한다. `state.json`이 없거나 읽히지 않으면 위치·프리셋·예약의 복원이 불가능할 수 있다. 빈 파일로 대체하지 않는다.
4. Arduino Lab for MicroPython에서 **하단 보드**를 선택하고 REPL에서 `import sys, os`, `print(sys.version)`, `print(os.listdir('/'))`를 차례로 실행한다. [Files]에서 루트 파일을 하단 전용 폴더로 복사한다. 리모컨은 동일 모델이므로 장치 라벨과 포트를 구분한다.
5. PC에서 복사한 파일을 열어 누락과 기기 혼동 여부를 확인한다. 백업만 수행했다면 보드 편집기 연결을 해제하고 상·하단을 원래 상태로 돌린 뒤 `sudo systemctl start capstone.service`로 재개한다.

## 2. 복원과 자동 시작

1. 하단 펌웨어를 확인하고 기존 `boot.py`의 내용을 검토해 복원한다. 하단 제어 파일과 공통 파일 두 개를 보드 루트에 둔다. 상단과 하단에 같은 버전의 `motion_safety.py`와 같은 실측 `motion_config.json`을 사용한다. 편집기 연결을 끊고 전원을 다시 켠다.
2. 상단에 [환경 설치 명령](raspberry-pi/requirements.txt)을 적용하고 백업한 파일을 복원한다. [OS 목록](raspberry-pi/os-packages.txt)과 [Python 목록](raspberry-pi/python-packages.txt)은 비교용 전체 기록이다. `pip install -r`에는 상단용 `requirements.txt`만 사용한다.
3. Bluetooth와 UART를 활성화하고 XBee에 할당한 포트가 시리얼 콘솔과 겹치지 않는지 확인한다. 기본값은 `/dev/ttyAMA0`, 9,600 bps다. 다른 포트를 쓰면 서비스의 `[Service]`에 `Environment="IOTSBC_XBEE_PORT=실제장치경로"`를 지정한다.
4. 서비스 원본을 `/etc/systemd/system/capstone.service`에 복원한다. 원본이 없으면 동봉 예시를 검토하고 배치한다. 예시는 `User=root`로 실행하고 `IOTSBC_XBEE_AT_RESET=1`로 XBee 초기화를 시도한다. 실행 파일과 상위 폴더의 쓰기 권한을 점검한다. 일반 사용자가 변경 가능한 경로에서 관리자 권한으로 실행하지 않는다.
5. `WorkingDirectory`와 `ExecStart`의 절대 경로를 확인한다. 가상환경을 쓴다면 `ExecStart`와 아래 검사 명령의 `/usr/bin/python3`를 설치한 가상환경의 `bin/python` 절대 경로로 바꾼다. 서비스에 `--rf-check`, `--local-only`, `--initialize-home`을 넣지 않는다.

```sh
/usr/bin/python3 -c "import gpiozero, bluezero, serial, gpiod, gi, dbus, lgpio"
sudo systemctl daemon-reload
sudo systemctl enable capstone.service
sudo systemctl restart capstone.service
systemctl is-enabled capstone.service
systemctl is-active capstone.service
sudo journalctl -u capstone.service -b -n 100 --no-pager
```

`enabled`는 자동 시작 등록, `active`는 실행 중을 뜻한다. 재부팅 뒤 직접 프로그램을 실행하기 전에 마지막 세 명령을 다시 확인한다. `[LOWER_SYNC_READY]`가 나오고 실제 위치와 앱 표시가 맞는지 확인한다. **상단 프로그램이 다시 시작되면 앱을 연결해 `앱 시간 동기화 완료`를 확인해야 예약이 실행된다.**

| 상단 로그 | 확인할 사항 |
| --- | --- |
| `[LOWER_SYNC_WAIT]`, `[LOWER_SYNC_PENDING]` | 하단 전원, UART 송수신, XBee 연결, 하단 `main.py`와 공통 파일을 확인한다. 구형 프레임만 수신하면 하단 버전을 점검한다. |
| `[LOCAL_REFERENCE_MISSING]` | 실기기 상태 백업과 실제 위치를 먼저 확인한다. `--initialize-home`은 설치 담당자가 기계 홈을 확인한 최초 등록에만 사용한다. 일반 위치 오차는 앱의 [위치 오차 보정]에서 조정한다. |
| `[CONFIG]` 또는 `[LOCAL_FAULT]` | 로그 원문에서 설치값 누락, 잘못된 설정 또는 모터·수신기 오류를 구분해 원인을 해결한 뒤 재시작한다. |

## 3. 리모컨과 앱 검수

**RF 수신 단독 시험** · 블라인드를 멈추고 상단에서 아래 명령을 실행한다. 서비스와 시험 프로그램을 동시에 실행하지 않는다. 가상환경 사용 시 앞서 확인한 Python 경로를 사용한다.

```sh
sudo systemctl stop capstone.service
cd /home/iot/Downloads
sudo /usr/bin/python3 main.py --rf-check
```

일반 모드에서 상단 올림을 짧게 눌렀다 놓아 `F0 11 03`, 빨간 ■를 눌러 `F0 00 00`에 해당하는 로그를 확인한다. 무표시 키는 보내는 명령이 없다. `Ctrl+C`로 시험을 마치고 `sudo systemctl start capstone.service`를 실행한다. 다시 동기화한 뒤 실제 이동과 정지는 별도로 검수한다.

**앱** · 앱 담당자에게 받은 설치본을 대상 스마트폰에서 확인한다. 소스 재현 시에는 `IoTSBCApp/`에서 `npm ci`와 대상 OS별 개발 빌드 명령을 실행한다. 패치 7개 중 `expo-modules-core`는 3.0.29용 패치가 3.0.30에 적용돼 버전 경고가 나온다. 2026년 12월 17일 별도 환경에서 패치 적용까지 확인했다. BLE 연결 후 위치 확인, 개별 이동, 전체 정지, 프리셋 저장과 실행, 일회 예약을 시험한다. 상단을 재시작한 뒤 시간 동기화와 저장 상태도 확인한다.

## 4. 인계 기록

| 대상 | 식별 정보와 인계 위치 | 결과와 담당자 |
| --- | --- | --- |
| 상단 백업 | 장소 ____ / ID ____ / 날짜 ____ / 경로 ____ | 서비스 원본 / 자동 시작 / 하단 동기화 |
| 하단 백업 | ID ____ / 펌웨어 ____ / 날짜 ____ / 경로 ____ | 부팅 파일 / 설정 대조 / 전원 재투입 |
| 리모컨 | 보드 ID ____ / 소스 버전 ____ / 경로 ____ | 컴파일 / 업로드 / RF 수신 / 실제 정지 |
| 앱 설치본 | 파일명 ____ / 버전·빌드 ____ / OS ____ / 경로 ____ | 배포 담당자 / 스마트폰과 OS / 설치일 / BLE 시험 |

기록란에 실제 값과 확인일, 담당자를 기입한다. 확인하지 못한 항목은 미확인으로 남기고 인수인계서 제6절의 검수 결과와 대조한다.
