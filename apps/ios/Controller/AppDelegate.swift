import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let workspace = WorkspaceController()
    private let tabs = UITabBarController()
    private let shield = UIView()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let local = UINavigationController(rootViewController: LocalProjects())
        workspace.tabBarItem = UITabBarItem(title: "远程", image: UIImage(systemName: "desktopcomputer"), tag: 0)
        local.tabBarItem = UITabBarItem(title: "本机", image: UIImage(systemName: "folder"), tag: 1)
        tabs.viewControllers = [workspace, local]
        tabs.delegate = self
        window.rootViewController = tabs
        window.makeKeyAndVisible()
        self.window = window
        shield.backgroundColor = .systemBackground
        shield.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    }

    func sceneWillResignActive(_ scene: UIScene) {
        workspace.setActive(false)
        guard let window else { return }
        shield.frame = window.bounds
        window.addSubview(shield)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        shield.removeFromSuperview()
        workspace.setActive(tabs.selectedViewController === workspace)
    }
}

extension SceneDelegate: UITabBarControllerDelegate {
    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        workspace.setActive(viewController === workspace && window?.windowScene?.activationState == .foregroundActive)
    }
}
