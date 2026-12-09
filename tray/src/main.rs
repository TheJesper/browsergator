#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod gateway;
use gateway::{Gateway, Status};
use std::{
    env,
    error::Error,
    fs::{self, File, OpenOptions},
    io::Cursor,
    path::PathBuf,
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::Duration,
};
use tao::{
    event::{Event, StartCause},
    event_loop::{ControlFlow, EventLoopBuilder},
};
use tray_icon::{
    Icon, TrayIcon, TrayIconBuilder,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};

enum Command {
    Refresh,
    Start,
}
enum Message {
    Menu(MenuEvent),
    State(Status, Option<&'static str>),
}

struct Panel {
    _icon: TrayIcon,
    status: MenuItem,
    start: MenuItem,
    copy: MenuItem,
    refresh: MenuItem,
    quit: MenuItem,
}

impl Panel {
    fn new() -> Result<Self, Box<dyn Error>> {
        let status = MenuItem::new("Checking gateway…", false, None);
        let start = MenuItem::new("Start agent Chrome", false, None);
        let copy = MenuItem::new("Copy MCP endpoint", true, None);
        let refresh = MenuItem::new("Refresh status", true, None);
        let quit = MenuItem::new("Quit menu", true, None);
        let menu = Menu::new();
        menu.append_items(&[
            &status,
            &PredefinedMenuItem::separator(),
            &copy,
            &refresh,
            &start,
            &PredefinedMenuItem::separator(),
            &quit,
        ])?;
        let data =
            Cursor::new(include_bytes!("../../assets/brand/browsergator-mascot-64.png").as_slice());
        let mut reader = png::Decoder::new(data).read_info()?;
        let mut rgba = vec![0; reader.output_buffer_size().ok_or("Invalid tray icon")?];
        let image = reader.next_frame(&mut rgba)?;
        let icon = TrayIconBuilder::new()
            .with_tooltip("Browsergator")
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(true)
            .with_icon(Icon::from_rgba(rgba, image.width, image.height)?)
            .build()?;
        Ok(Self {
            _icon: icon,
            status,
            start,
            copy,
            refresh,
            quit,
        })
    }
}

// OS file locks are released even if the tray process crashes. Never unlink the locked file.
fn lock_panel() -> Result<Option<File>, Box<dyn Error>> {
    #[cfg(target_os = "windows")]
    let parent = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Missing LOCALAPPDATA")?);
    #[cfg(target_os = "macos")]
    let parent = PathBuf::from(env::var_os("HOME").ok_or("Missing HOME")?)
        .join("Library/Application Support");
    let dir = parent.join("Browsergator");
    fs::create_dir_all(&dir)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("tray.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let gateway = Gateway::from_environment()?;
    if env::args().nth(1).as_deref() == Some("--status") {
        println!("{} · {}", gateway.status().label, gateway.endpoint());
        return Ok(());
    }
    let Some(_lock) = lock_panel()? else {
        return Ok(());
    };
    let endpoint = gateway.endpoint();
    #[allow(unused_mut)]
    let mut event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
        event_loop.set_activate_ignoring_other_apps(false);
    }
    let menu_proxy = event_loop.create_proxy();
    MenuEvent::set_event_handler(Some(move |event| {
        let _ = menu_proxy.send_event(Message::Menu(event));
    }));
    let proxy = event_loop.create_proxy();
    let (send, receive) = mpsc::sync_channel(1);
    let mut panel = None;
    let mut worker = Some(move || {
        loop {
            let error = match receive.recv_timeout(Duration::from_secs(30)) {
                Ok(Command::Start) => gateway.start().err(),
                Ok(Command::Refresh) | Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            if proxy
                .send_event(Message::State(gateway.status(), error))
                .is_err()
            {
                return;
            }
        }
    });
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                match Panel::new() {
                    Ok(ui) => panel = Some(ui),
                    Err(e) => {
                        eprintln!("Cannot create Browsergator menu: {e}");
                        *flow = ControlFlow::Exit;
                        return;
                    }
                }
                if let Some(work) = worker.take() {
                    thread::spawn(work);
                }
                let _ = send.try_send(Command::Refresh);
            }
            Event::UserEvent(Message::State(state, error)) => {
                if let Some(ui) = &panel {
                    ui.status.set_text(error.unwrap_or(state.label));
                    ui.start.set_enabled(state.can_start);
                    ui.refresh.set_enabled(true);
                }
            }
            Event::UserEvent(Message::Menu(event)) => {
                let Some(ui) = &panel else {
                    return;
                };
                if event.id == ui.quit.id() {
                    *flow = ControlFlow::Exit;
                }
                if event.id == ui.copy.id() {
                    let result =
                        arboard::Clipboard::new().and_then(|mut cb| cb.set_text(endpoint.as_str()));
                    ui.status.set_text(if result.is_ok() {
                        "MCP endpoint copied"
                    } else {
                        "Clipboard unavailable"
                    });
                }
                let command = if event.id == ui.start.id() {
                    Some(Command::Start)
                } else if event.id == ui.refresh.id() {
                    Some(Command::Refresh)
                } else {
                    None
                };
                if let Some(command) = command
                    && send.try_send(command).is_ok()
                {
                    ui.status.set_text("Contacting gateway…");
                    ui.start.set_enabled(false);
                    ui.refresh.set_enabled(false);
                }
            }
            _ => {}
        }
    })
}
